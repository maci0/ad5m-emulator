// The tests leave no process behind, however they end.
//
//   term-X   test X gets SIGTERM while its machine runs: it ends, and so do QEMU
//            and every other process below it. Those of tests/usb also end with
//            status 143 and remove their temporary directory
//   kill-X   the same with SIGKILL
//   setup-X  a step fails after the machine has started: test X itself ends its
//            machine
//
// No disk overlay may stay in TMPDIR either. A child that does not act on
// SIGTERM is a case of lib/lib.test.ts. AD5M_DISK is an image of
// tools/image/build-disk.ts; AD5M_QEMU and MCU_IMAGES are in lib/paths.ts. The
// name of a skipped case says what it needs:
//   AD5M_IAP        eboard bootloader (default: build/iap/eboard_iap_64k.bin)
//   AD5M_CONTROL, AD5M_ROOTFS       for mcu/stock-flash.ts, see there
//   KLIPPER, KLIPPY_PYTHON, AD5M_CONFIG, VCLOCK     for plant/klippy-e2e.ts
//   AD5M_AREA       boot area, for bootchain-disk
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Child, start } from './lib/child.ts';
import { DISK, MCU_IMAGES, QEMU, ROOT } from './lib/paths.ts';
import { alive, below, commandLine, handlesSigterm, killAll, type Process } from './lib/processes.ts';
import { discard, MEMORY, temporary } from './lib/temporary.ts';
import { until, within } from './lib/wait.ts';
import { DICTIONARY, EBOARD_BIN } from './mcu/machine.ts';
import { fromImage } from './usb/files.ts';

const IAP = process.env.AD5M_IAP ?? join(ROOT, 'build/iap/eboard_iap_64k.bin');
const MCUS = [MCU_IMAGES, IAP];
const UPDATE = [...MCUS, EBOARD_BIN];
const LOADER = join(MCU_IMAGES, 'ad5mpro_eboard_bootloader.bin');
const KLIPPER = ['KLIPPER', 'KLIPPY_PYTHON', 'AD5M_CONFIG', 'VCLOCK'];
const LIMIT = 120_000;

interface Program {
  /** OUT, KERNEL and DTB stand for files that each case has. */
  command: string[];
  /** Files (with a slash), variables (in capitals) and programs. */
  needs?: string[];
  /** The process to wait for, if it is not QEMU. */
  runs?: string;
  /** How it ends after SIGTERM, with an empty TMPDIR. */
  status?: number | string;
}

const bun = (path: string, ...args: string[]): string[] => [process.execPath, join(ROOT, 'tests', path), ...args];
const cases = (path: string, name?: string): string[] => [process.execPath, 'test', join(ROOT, 'tests', path), ...(name ? ['-t', name] : [])];
const disk = DISK ?? '';
const boot = ['--kernel', 'KERNEL', '--dtb', 'DTB', '--disk', disk, '--qemu', QEMU];
const full = [...boot, '--mcus', MCU_IMAGES, '--iap', IAP];

const PROGRAMS: Record<string, Program> = {
  usb: { command: cases('usb/stick.test.ts'), needs: ['sfdisk', 'mkfs.fat'], status: 143 },
  camera: { command: cases('usb/camera.test.ts', 'camera, basic'), status: 143 },
  display: { command: cases('display/display.test.ts') },
  'display-boot': { command: bun('display/boot.ts', disk, 'OUT', '--qemu', QEMU) },
  'soc-boot': { command: cases('soc/boot.test.ts', 'comes to the login') },
  'soc-script': { command: cases('soc/boot.test.ts', 'the start script') },
  emac: { command: cases('soc/emac.test.ts', 'random registers') },
  'full-stack': { command: bun('soc/full-stack.ts', ...full, '--out', 'OUT'), needs: MCUS },
  'stall-hunt': { command: bun('soc/stall-hunt.ts', ...boot, '--out', 'OUT') },
  'test-mcu': { command: bun('mcu/test-mcu.ts', '-j', '1', 'stepper'), needs: [...UPDATE, DICTIONARY] },
  'bench-mcu': { command: bun('mcu/bench-mcu.ts', 'edges', '-j', '1', 'stepper'), needs: MCUS },
  'iap-probe': { command: bun('mcu/iap-probe.ts', IAP, 'banner'), needs: MCUS },
  'mcu-update': { command: bun('mcu/mcu-update.ts', IAP), needs: UPDATE },
  'stock-flash': { command: bun('mcu/stock-flash.ts', IAP), needs: [...UPDATE, 'AD5M_CONTROL', 'AD5M_ROOTFS', 'bwrap', 'qemu-arm'], runs: 'IAPCommand' },
  'klippy-e2e': { command: bun('plant/klippy-e2e.ts', 'sensors'), needs: [MCU_IMAGES, ...KLIPPER], runs: 'klippy.py' },
  'guest-motion': { command: bun('plant/guest-motion.ts', ...full), needs: MCUS },
  boards: { command: cases('plant/boards.test.ts'), needs: [LOADER] },
  'ui-faults': { command: bun('plant/ui-faults.ts', 'bed-open-target', 'OUT', ...full), needs: MCUS },
  bootchain: { command: cases('bootchain/bootchain.test.ts', 'boot ROM'), status: 143 },
  'bootchain-disk': { command: cases('bootchain/bootchain.test.ts', 'boot chain comes to the login'), needs: ['AD5M_AREA'], status: 143 },
  'bootchain-boot': { command: bun('bootchain/boot.ts', disk, 'OUT', '--kernel', 'INPUTS') },
};

/** The step that fails is explained in late.ts. */
const SETUPS: Record<string, Program & { late: string }> = {
  camera: { ...PROGRAMS.camera!, late: 'cap.py' },
  display: { command: cases('display/display.test.ts', 'pixel formats'), late: 'connect' },
  emac: { command: cases('soc/emac.test.ts', 'reset values'), late: 'connect' },
  'full-stack': { ...PROGRAMS['full-stack']!, late: 'connect' },
  'test-mcu': { ...PROGRAMS['test-mcu']!, late: 'connect' },
  'mcu-update': { ...PROGRAMS['mcu-update']!, late: 'connect' },
  'klippy-e2e': { ...PROGRAMS['klippy-e2e']!, late: 'connect' },
  'klippy-e2e-twin': { ...PROGRAMS['klippy-e2e']!, late: 'twin' },
  'guest-motion': { ...PROGRAMS['guest-motion']!, late: 'login:' },
  boards: { command: cases('plant/boards.test.ts', 'goes on in a new process'), needs: [LOADER], late: 'connect' },
};

/** For all cases: the kernel, its device tree, and a setpriv that does not end QEMU with the test. */
let inputs: string;
/** For one case. */
let tmp: string;

beforeAll(() => {
  // Shared memory may be mounted without the right to run a program from it.
  mkdirSync(join(ROOT, '.scratch'), { recursive: true });
  inputs = temporary('cleanup', join(ROOT, '.scratch'));
  if (DISK) fromImage(DISK, inputs, 'uImage', 'sunxi.dtb');
  const setpriv = join(inputs, 'bin/setpriv');
  mkdirSync(dirname(setpriv));
  writeFileSync(setpriv, '#!/bin/sh\nshift 2\nexec "$@"\n');
  chmodSync(setpriv, 0o755);
});
afterAll(() => discard(inputs));

function begin(command: readonly string[], env: Record<string, string>, output: 'ignore' | 'pipe'): Child {
  const files: Record<string, string> = { OUT: join(tmp, 'out'), KERNEL: join(inputs, 'uImage'), DTB: join(inputs, 'sunxi.dtb'), INPUTS: inputs };
  return start(command.map((arg) => files[arg] ?? arg), {
    cwd: ROOT, stdout: output, stderr: output,
    env: { ...process.env, QEMU, AD5M_QEMU: QEMU, AD5M_KERNEL: files.KERNEL, AD5M_IAP: IAP, MCU_IMAGES, TMPDIR: tmp, ...env },
  });
}

const isQemu = (p: Process): boolean => commandLine(p)[0]!.includes('qemu-system');
const ended = (child: Child): boolean => child.exitCode !== null || child.signalCode !== null;

/** The processes below the test, once each QEMU has its signal handlers. */
function running(child: Child, runs: string): Promise<Process[]> {
  return until(runs, () => {
    if (ended(child)) throw new Error(`the test has ended with ${child.exitCode ?? child.signalCode}`);
    const processes = below(child.pid);
    const machines = processes.filter(isQemu);
    return machines.length > 0 && machines.every(handlesSigterm) && processes.some((p) => commandLine(p).some((arg) => arg.includes(runs))) && processes;
  }, 40, 0.02);
}

async function gone(processes: readonly Process[]): Promise<void> {
  try {
    await until('end of all processes', () => !processes.some(alive), 5);
  } catch (e) {
    throw new Error(`still runs: ${processes.filter(alive).map((p) => commandLine(p)[0]).join(', ')}`, { cause: e });
  }
  expect(readdirSync(tmp).filter((name) => name.startsWith('vl.'))).toEqual([]);
}

/** The directories in .scratch that some tests keep; the twin of QEMU is in them. */
const kept = (processes: readonly Process[]): string[] =>
  processes.flatMap(commandLine).flatMap((arg) => /,twin=([^,]+)/.exec(arg)?.[1] ?? []).map((twin) => dirname(twin)).filter((dir) => dirname(dir) === join(ROOT, '.scratch'));

/** Nothing of a failed case stays either. */
async function clear(child: Child, processes: readonly Process[], folders: readonly string[]): Promise<void> {
  const all = [...processes, ...below(child.pid)];
  child.kill('SIGKILL');
  await within('end of the test', child.exited, 10);
  killAll(all);
  for (const dir of folders) rmSync(dir, { recursive: true, force: true });
}

const there = (need: string): boolean => (need.includes('/') ? existsSync(need) : !!(/^[A-Z]/.test(need) ? process.env[need] : Bun.which(need)));

function add(name: string, needs: readonly string[], run: () => Promise<void>): void {
  const absent = [...(DISK ? [] : ['AD5M_DISK']), ...[QEMU, ...needs].filter((need) => !there(need))];
  test.skipIf(absent.length > 0)(absent.length ? `${name}, needs ${absent.join(', ')}` : name, async () => {
    tmp = temporary(name, MEMORY);
    try {
      await run();
    } finally {
      discard(tmp);
    }
  }, LIMIT);
}

for (const [name, { command, needs = [], runs = 'qemu-system', status }] of Object.entries(PROGRAMS)) {
  for (const [kind, signal] of [['term', 'SIGTERM'], ['kill', 'SIGKILL']] as const) {
    add(`${kind}-${name}`, needs, async () => {
      let processes: Process[] = [];
      let folders: string[] = [];
      const child = begin(command, {}, 'ignore');
      try {
        processes = await running(child, runs);
        folders = kept(processes);
        child.kill(signal);
        await within('end of the test', child.exited, 20);
        await gone(processes);
        if (signal === 'SIGTERM' && status !== undefined) {
          expect<number | string | null>(child.exitCode ?? child.signalCode).toBe(status);
          expect(readdirSync(tmp)).toEqual([]);
        }
      } finally {
        await clear(child, processes, folders);
      }
    });
  }
}

for (const [name, { command, needs = [], late }] of Object.entries(SETUPS)) {
  add(`setup-${name}`, needs, async () => {
    const seen = new Map<number, Process>();
    const folders = new Set<string>();
    let machine = false;
    // Behind "bun" or "bun test".
    const at = command[1] === 'test' ? 2 : 1;
    const child = begin([...command.slice(0, at), '--preload', join(import.meta.dir, 'late.ts'), ...command.slice(at)], { LATE: late, PATH: `${join(inputs, 'bin')}:${process.env.PATH}` }, 'pipe');
    const output = Promise.all([child.stdout, child.stderr].map((stream) => new Response(stream as ReadableStream).text()));
    try {
      await until('end of the test', () => {
        for (const p of below(child.pid)) seen.set(p.pid, p);
        const processes = [...seen.values()];
        machine ||= processes.some(isQemu);
        for (const dir of kept(processes)) folders.add(dir);
        return ended(child);
      }, 60, 0.02);
      await gone([...seen.values()]);
      const text = (await within('end of the output', output, 5)).join('\n');
      expect(text).toContain('late setup');
      expect(machine, text).toBe(true);
      expect(child.exitCode, text).toBeGreaterThan(0);
    } finally {
      await clear(child, [...seen.values()], [...folders]);
    }
  });
}
