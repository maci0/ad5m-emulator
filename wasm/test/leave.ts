// Loads and stores that leave compiled code: page faults, a device, a
// watchpoint and pages with code in them. Every build has to print what the
// first one prints, registers and timer included. See leave.S.
// Usage: bun wasm/test/leave.ts BUILD [CANDIDATE...]      TB=MIB as in repeat.ts
// Needs arm-none-eabi-gcc, or that of scripts/build-iap.sh. A build takes about 20 s.
// SPDX-License-Identifier: GPL-2.0-or-later
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { runVm } from './run';

const root = new URL('../..', import.meta.url).pathname;
const builds = process.argv.slice(2);
if (builds.length < 1) throw new Error('usage: bun wasm/test/leave.ts BUILD [CANDIDATE...]');
const dir = `${root}.scratch/leave/`;
mkdirSync(dir, { recursive: true });
const pinned = `${process.env.AD5M_CACHE ?? `${homedir()}/.cache/ad5m-emulator`}/toolchains/gcc-arm-none-eabi-10.3-2021.10/bin/arm-none-eabi-gcc`;
const gcc = Bun.which('arm-none-eabi-gcc') ?? (existsSync(pinned) ? pinned : null);
if (!gcc) throw new Error('no arm-none-eabi-gcc: run scripts/build-iap.sh once');
const elf = `${dir}leave-${process.pid}.elf`;
const made = Bun.spawnSync([gcc, '-nostdlib', '-mcpu=cortex-a7', '-Wl,-Ttext=0x40100000', '-Wl,--build-id=none',
  '-o', elf, `${root}wasm/test/leave.S`], { stderr: 'inherit' });
if (made.exitCode !== 0) process.exit(1);

async function run(build: string): Promise<string[]> {
  let text = '';
  let log = '';
  const ok = await runVm({
    build, files: { '/leave.elf': elf }, limitMs: 120_000,
    args: ['-M', 'orangepi-pc', '-display', 'none', '-monitor', 'none', '-chardev', 'wasm,id=con', '-serial', 'chardev:con',
      '-icount', 'shift=0,sleep=off', '-kernel', '/leave.elf', ...(process.env.TB ? ['-accel', `tcg,tb-size=${process.env.TB}`] : [])],
    onReport: (r) => {
      text += r.console;
      log += r.log;
      return /[Z!]\r?\n?$/.test(text) || r.phase === 'error' ? 'stop' : undefined;
    },
  });
  if (!ok || !/Z\s*$/.test(text)) throw new Error(`${build}: ${ok ? 'an exception that was not expected' : 'no end within 120 s'}\n${text}\n${log.slice(-2000)}`);
  return text.trim().split(/\r?\n/);
}

/** Which cases have to abort. */
const ABORTS: Record<string, boolean> = { P: true, E: true, R: true, W: true, U: false, D: false, C: false };
let failed = 0;
const first = await run(builds[0]!);
for (const line of first) {
  const expected = ABORTS[line[0]!];
  if (expected !== undefined && (parseInt(line.slice(3, 11), 16) > 0) !== expected) {
    console.log(`FAILED ${builds[0]}: ${expected ? 'no abort' : 'an abort'} in ${line}`);
    failed++;
  }
}
console.log(`${builds[0]}: ${first.length} lines\n${first.slice(0, 26).join('\n')}`);
for (const build of builds.slice(1)) {
  const got = await run(build);
  const other = first.flatMap((line, i) => line === got[i] ? [] : [`  ${line}\n  ${got[i] ?? 'nothing'}`]);
  if (other.length || got.length !== first.length) {
    failed++;
    console.log(`FAILED ${build}: ${other.length} of ${first.length} lines differ\n${other.slice(0, 8).join('\n')}`);
  } else console.log(`ok ${build}: ${got.length} equal lines`);
}
process.exit(failed ? 1 : 0);
