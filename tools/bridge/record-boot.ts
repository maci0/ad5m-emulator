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

import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isHome, isPrintDone } from '../../web/src/twin/chapters.ts';
import { type LiveClient, report, roundTrip } from './roundtrip.ts';

const ROOT = resolve(import.meta.dir, '../..');
/** Boot partition of the stock eMMC layout, as in tests/display/boot.py. */
const P1_OFFSET = 73728 * 512;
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

/** Resume the paused machine over QMP; 5 s limit. */
function powerOn(path: string): Promise<void> {
  return new Promise((done, fail) => {
    const sock = connect(path);
    let text = '';
    const timer = setTimeout(() => fail(new Error('QMP does not answer')), 5000);
    sock.on('error', fail);
    sock.on('connect', () => sock.write('{"execute":"qmp_capabilities"}\n{"execute":"cont"}\n'));
    sock.on('data', (d: Buffer) => {
      text += d.toString();
      if ((text.match(/"return"/g) ?? []).length < 2) return;
      clearTimeout(timer);
      sock.end();
      done();
    });
  });
}

const split = process.argv.indexOf('--', 2);
const { values: v, positionals } = parseArgs({
  args: process.argv.slice(2, split < 0 ? undefined : split),
  allowPositionals: true,
  options: {
    qemu: { type: 'string', default: join(ROOT, 'build/native/qemu-system-arm') },
    mcus: { type: 'string' },
    iap: { type: 'string', default: join(homedir(), '.cache/ad5m-emulator/iap/eboard_iap_64k.bin') },
    'flash-boot': { type: 'boolean', default: false },
    area: { type: 'string' },
    icount: { type: 'string' },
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
for (const f of ['twin.bin', 'qmp', 'console', 'disk.qcow2', 'trace']) rmSync(at(f), { recursive: true, force: true });

function tool(cmd: string[]): void {
  const r = Bun.spawnSync(cmd, { timeout: 30_000 });
  if (!r.success) throw new Error(`${cmd[0]}: ${r.stderr.toString().trim()}`);
}

const [qemuImg, qemuIo] = ['qemu-img', 'qemu-io'].map((n) => join(v.qemu, '..', n)) as [string, string];
if (v.area) {
  tool(['python3', join(ROOT, 'tools/bootchain/bootarea.py'), 'overlay', '--area', v.area, '--qemu-io', qemuIo, '--qemu-img', qemuImg, resolve(image), at('disk.qcow2')]);
} else {
  // The card model wants a power of two; the guest sees unused space.
  tool([qemuImg, 'create', '-q', '-f', 'qcow2', '-F', 'raw', '-b', resolve(image), at('disk.qcow2'), '8G']);
}
const boot: string[] = [];
if (!v.area && !v['flash-boot']) {
  for (const f of ['uImage', 'sunxi.dtb']) {
    rmSync(at(f), { force: true });
    tool(['mcopy', '-n', '-i', `${resolve(image)}@@${P1_OFFSET}`, `::${f}`, at(f)]);
  }
  boot.push('-kernel', at('uImage'), '-dtb', at('sunxi.dtb'));
}
let machine = `ad5m,twin=${at('twin.bin').replaceAll(',', ',,')}`;
if (v.mcus) {
  const pick = (glob: string) => {
    const name = [...new Bun.Glob(glob).scanSync(v.mcus!)].sort().at(-1);
    if (!name) throw new Error(`No ${glob} in ${v.mcus}`);
    return join(v.mcus!, name).replaceAll(',', ',,');
  };
  machine += `,mainboard-fw=${pick('Mainboard-*.bin')},eboard-fw=${pick('Eboard-*.{hex,bin}')},eboard-boot=${v.iap.replaceAll(',', ',,')}`;
}

if (v.icount) boot.push('-icount', v.icount);

const qemu = Bun.spawn([v.qemu, '-M', machine, ...boot, '-S', '-display', 'none', '-nic', 'none',
  '-drive', `file=${at('disk.qcow2').replaceAll(',', ',,')},if=sd,format=qcow2,index=0`,
  '-chardev', `socket,id=con,path=${at('console')},server=on,wait=off,logfile=${at('console.log')}`, '-serial', 'chardev:con',
  '-qmp', `unix:${at('qmp')},server=on,wait=off`], { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' });

async function run(live: LiveClient): Promise<void> {
  const deadline = Date.now() + timeoutS * 1000;
  const now = () => live.latest?.vtimeNs ?? 0n;
  const wait = async (what: string, ok: () => boolean) => {
    while (!ok()) {
      if (qemu.exitCode !== null) throw new Error(`QEMU exited with ${qemu.exitCode}`);
      if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
      await Bun.sleep(20);
    }
    console.log(`${(Number(now()) / 1e9).toFixed(1)} s virtual: ${what}`);
  };
  await powerOn(at('qmp'));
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
  for (const end = Date.now() + 10_000; !(existsSync(at('qmp')) && existsSync(at('console')) && existsSync(at('twin.bin'))); await Bun.sleep(50)) {
    if (qemu.exitCode !== null || Date.now() > end) throw new Error('QEMU did not start');
  }
  ok = report(await roundTrip({
    twin: at('twin.bin'), trace: at('trace'), bridgeArgs: ['--console', at('console')], timeoutS: timeoutS + 60,
    recorderArgs: split < 0 ? [] : process.argv.slice(split + 1), run,
  }));
} finally {
  qemu.kill();
  await qemu.exited;
}
process.exit(ok ? 0 : 1);
