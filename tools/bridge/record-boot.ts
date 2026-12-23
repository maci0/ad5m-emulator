#!/usr/bin/env bun
// Records the opening run in one command: starts QEMU paused with a temporary
// overlay on IMAGE, attaches the bridge and the recorder, switches the machine
// on, starts a print by touch, waits for its end, and compares the recording
// with the live run.
//
// Usage: bun tools/bridge/record-boot.ts IMAGE OUT_DIR [--qemu FILE]
//        [--mcus DIR] [--iap FILE] [--area DIR | --flash-boot]
//        [--icount OPTIONS] [--no-print] [--timeout-s 3600]
//        [-- RECORDER_OPTIONS]
//
//   --mcus DIR    controller images as in scripts/run-native.sh
//   --area DIR    put this boot area (tools/bootchain/build.sh) into the
//                 overlay and start from power on, without -kernel
//   --flash-boot  the same with the boot chain that IMAGE holds
//   --icount OPT  QEMU's -icount, e.g. shift=1,sleep=off: a busy host then slows
//                 the run down instead of leaving gaps in it
//   --no-print    end at the page of the file
//
// OUT_DIR/trace is the recording. The rest (disk overlay, kernel, console log)
// holds vendor data: keep OUT_DIR in .scratch and publish only the trace, after
// tools/bridge/inspect-trace.ts and a look at every picture it writes.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isHome, isPrintDone } from '../../web/src/twin/chapters.ts';
import { startMachine } from './machine.ts';
import { type LiveClient, report, roundTrip } from './roundtrip.ts';

const ROOT = resolve(import.meta.dir, '../..');
const CMD_TOUCH = 1;

interface Tap { s: number; x: number; y: number }

/**
 * Taps in virtual seconds after the home screen, as in the run for gate G5: the
 * list of files, its first file. The info page (40,428) is never opened: it
 * lists the identity.
 */
const TAPS: readonly Tap[] = [
  { s: 4, x: 40, y: 176 },
  { s: 9, x: 180, y: 200 },
];
const START: Tap = { s: 15, x: 430, y: 404 };
/** Virtual seconds shown after the last event. */
const TAIL_S = 6;
/**
 * The home screen counts as shown once it has not changed for this long. A still
 * picture alone does not tell: the start dialog stands still for up to 20 s.
 */
const SETTLED_NS = 2_000_000_000n;

const split = process.argv.indexOf('--', 2);
const { values: v, positionals } = parseArgs({
  args: process.argv.slice(2, split < 0 ? undefined : split),
  allowPositionals: true,
  options: {
    qemu: { type: 'string', default: join(ROOT, 'build/native/qemu-system-arm') },
    mcus: { type: 'string' },
    iap: { type: 'string', default: join(ROOT, 'build/iap/eboard_iap_64k.bin') },
    'flash-boot': { type: 'boolean', default: false },
    area: { type: 'string' },
    icount: { type: 'string', default: 'off' },
    'no-print': { type: 'boolean', default: false },
    'timeout-s': { type: 'string', default: '3600' },
  },
});
const [image, outArg] = positionals;
const timeoutS = Number(v['timeout-s']);
if (!image || !outArg || !(timeoutS > 0)) {
  console.error('Usage: record-boot.ts IMAGE OUT_DIR [--qemu FILE] [--mcus DIR] [--iap FILE] [--area DIR | --flash-boot] [--icount OPTIONS] [--no-print] [--timeout-s 3600] [-- RECORDER_OPTIONS]');
  process.exit(2);
}
const out = resolve(outArg);
mkdirSync(out, { recursive: true });
const at = (name: string) => join(out, name);
rmSync(at('trace'), { recursive: true, force: true });
const machine = await startMachine({
  image, dir: out, qemu: v.qemu, mcus: v.mcus, iap: v.iap, icount: v.icount, consoleLog: true,
  boot: v.area ? { area: v.area } : v['flash-boot'] ? 'flash' : {},
});
const { qemu } = machine;

async function run(live: LiveClient): Promise<void> {
  const deadline = Date.now() + timeoutS * 1000;
  const now = () => live.latest?.vtimeNs ?? 0n;
  const wait = async (what: string, ok: () => boolean) => {
    while (!ok()) {
      if (qemu.exitCode !== null || qemu.signalCode !== null) throw new Error(`QEMU exited with ${qemu.exitCode ?? qemu.signalCode}: ${machine.errors()}`);
      if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
      await Bun.sleep(20);
    }
    console.log(`${(Number(now()) / 1e9).toFixed(1)} s virtual: ${what}`);
  };
  await machine.powerOn();
  await wait('home screen settled', () => now() - (live.screens.at(-1)?.ns ?? 0n) > SETTLED_NS && isHome(live.screen));
  const home = now();
  const reached = (s: number) => () => now() - home >= BigInt(Math.round(s * 1e9));
  for (const t of v['no-print'] ? TAPS : [...TAPS, START]) {
    await wait(`touch ${t.x},${t.y}`, reached(t.s));
    live.command(CMD_TOUCH, t.x, t.y, 1);
    await wait('release', reached(t.s + 0.4));
    live.command(CMD_TOUCH, t.x, t.y, 0);
  }
  if (!v['no-print']) await wait('print completed', () => isPrintDone(live.screen));
  const end = now();
  await wait('end', () => now() - end >= BigInt(TAIL_S) * 1_000_000_000n);
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => qemu.kill());

let ok = false;
try {
  ok = report(await roundTrip({
    twin: machine.twin, trace: at('trace'), bridgeArgs: ['--console', machine.console], timeoutS: timeoutS + 60,
    recorderArgs: split < 0 ? [] : process.argv.slice(split + 1), run,
  }));
} finally {
  await machine.stop();
}
process.exit(ok ? 0 : 1);
