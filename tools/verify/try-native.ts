#!/usr/bin/env bun
// Tries the native machine of ad5m-emulator on this system: the official
// firmware reaches its home screen with a USB stick in the port, reads the
// stick, writes to its disk, ends at Ctrl-C, starts again from that disk, ends
// when its window is closed, and starts a third time.
// All in a new directory whose name has a space and an umlaut, which is deleted
// at the end, also after a failure: it holds the firmware. Prints no content of
// it. Used by bundles.yml and released.yml in .github/workflows.
//
// Usage: bun tools/verify/try-native.ts PROGRAM [DIR]
//
//   DIR  the native QEMU under its names in the release (pin-native.ts), with new
//        packs also these. Without DIR the program loads all from its public release.
// SPDX-License-Identifier: GPL-2.0-or-later

import { dlopen, FFIType } from 'bun:ffi';
import { closeSync, copyFileSync, existsSync, fdatasyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { isHome } from '../../web/src/twin/chapters.ts';
import { LiveClient } from '../bridge/roundtrip.ts';
import { SYSTEM } from '../bridge/system.ts';
import { systemName } from '../native.ts';
import { fileSystems } from './file-systems.ts';
import { serveRelease } from './serve-release.ts';

const windows = SYSTEM === 'windows';
/** The downloads and the disk. */
const READY_MS = 10 * 60_000;
/** From power on to the home screen: 35 s of the machine. A slow computer needs a multiple. */
const HOME_MS = 12 * 60_000;
/** QEMU gets 60 s to end by itself. */
const END_MS = 90_000;
/** Of the machine: the start dialog stands still for up to 20 s, but is not the home screen. */
const SETTLED_NS = 2_000_000_000n;
const PIECE = 4 << 20;
/** The partition of buildUsbStick(), and in its FAT32 boot sector the byte whose lowest bit Linux sets while it is mounted for writing. */
const STICK_STATE = (1 << 20) + 0x41;

const top = realpathSync(mkdtempSync(join(tmpdir(), 'ad5m-native-')));
const home = join(top, 'a directory, ä');
mkdirSync(home);
const env: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'local'), XDG_CACHE_HOME: undefined, XDG_DATA_HOME: undefined, AD5M_NO_UPDATE_CHECK: '1' };

const ok = (what: string, fine: boolean, more = ''): void => {
  if (!fine) throw new Error(`${what}: ${more || 'no'}`);
  console.log(`ok  ${what}`);
};

interface Run {
  /** What it has written so far. */
  text(): string;
  /** Null while it runs. */
  code(): number | null;
  send(event: Event): void;
  kill(): void;
}
const runs: Run[] = [];
/** Give text for the end of the log. */
const closing: (() => Promise<string>)[] = [];
type Event = 'Ctrl-C' | 'a closed window';

/** Starts the program in a terminal of its own, which gets the Ctrl-C and is closed as its window would be. */
function start(program: string, args: string[]): Run {
  if (windows) {
    // Git Bash starts programs with Ctrl-C ignored, and every child inherits that. A console of a user does not.
    const { symbols, close } = dlopen('kernel32.dll', { SetConsoleCtrlHandler: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 } });
    symbols.SetConsoleCtrlHandler(null, 0);
    close();
  }
  let text = '';
  const decoder = new TextDecoder();
  // Wide, so that no path is wrapped.
  const p = Bun.spawn([program, ...args], { env, terminal: { cols: 1000, rows: 50, data: (_, part) => void (text += decoder.decode(part, { stream: true })) } });
  const run: Run = {
    text: () => Bun.stripANSI(text).replaceAll('\r', ''),
    code: () => p.exitCode ?? (p.signalCode ? -1 : null),
    send: (event) => void (event === 'Ctrl-C' ? p.terminal!.write('\x03') : p.terminal!.close()),
    // Its QEMU ends with it.
    kill: () => p.kill('SIGKILL'),
  };
  runs.push(run);
  return run;
}

async function until(what: string, run: Run, ms: number, fine: () => boolean, more: () => string = () => ''): Promise<void> {
  for (const end = Date.now() + ms; !fine(); await Bun.sleep(100)) {
    if (run.code() !== null) throw new Error(`${what}: the program ended with ${run.code()}\n${run.text()}`);
    if (Date.now() > end) throw new Error(`${what}: not within ${ms / 1000} s. ${more()}\n${run.text()}`);
  }
}

/** Files below the directory of the trial whose name `is` accepts. */
const files = (is: RegExp): string[] => readdirSync(home, { recursive: true, encoding: 'utf8' }).filter((name) => is.test(name)).map((name) => join(home, name));

function stickMounted(): boolean {
  const [stick] = files(/live-[^/\\]+[/\\]stick\.img$/);
  if (stick === undefined) return false;
  const fd = openSync(stick, 'r');
  try {
    const state = Buffer.alloc(1);
    return readSync(fd, state, 0, 1, STICK_STATE) === 1 && (state[0]! & 1) === 1;
  } finally {
    closeSync(fd);
  }
}

/** The kept disk that the program has named. */
const keptIn = (text: string): string | undefined => /is kept in (.+\.img)\./.exec(text)?.[1];

/** How many pieces of 4 MiB of the factory disk are different in `kept`. */
function changed(kept: string, factory: string): number {
  const [a, b] = [openSync(kept, 'r'), openSync(factory, 'r')];
  const [x, y] = [Buffer.alloc(PIECE), Buffer.alloc(PIECE)];
  let n = 0;
  for (let at = 0, size = statSync(factory).size; at < size; at += PIECE) {
    const got = readSync(b, y, 0, PIECE, at);
    readSync(a, x, 0, got, at);
    if (x.compare(y, 0, got, 0, got) !== 0) n++;
  }
  closeSync(a);
  closeSync(b);
  return n;
}

/** Processes that have the directory of the trial in their command line. */
function processes(): string[] {
  const list = windows
    ? Bun.spawnSync(['powershell', '-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }'], { timeout: 60_000 })
    : Bun.spawnSync(['ps', '-axww', '-o', 'pid=,args='], { timeout: 20_000 });
  if (!list.success) throw new Error('the processes could not be listed');
  return list.stdout.toString().split('\n').filter((line) => line.includes(basename(top)));
}

async function ends(run: Run, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; run.code() === null && Date.now() < end;) await Bun.sleep(100);
  return run.code() !== null;
}

/** Seconds after the start of the machine at which macOS is asked what the processes do. */
const MOMENTS = [20, 80, 200];
const SAMPLE_S = 10;
/** Calls below this share of the samples of a thread are left out: the threads that work come last, below thousands of lines. */
const SAMPLE_SHARE = 0.005;

/** The calls in `graph`, the text of `sample`, that count. */
function mainCalls(graph: string): string[] {
  let least = 0;
  return graph.split('\n').filter((line) => {
    const [, of, thread] = /^[\s+!:|]*(\d+) (Thread_)?/.exec(line) ?? [];
    if (thread) least = Number(of) * SAMPLE_SHARE;
    return of === undefined || Number(of) >= least;
  });
}

/** Why the machine is slow in macOS: what each process does at some moments of a start. Never fails the trial. Call it to get the text. */
function watch(speed: () => string): () => Promise<string> {
  const said: string[] = [];
  const say = async (...cmd: string[]): Promise<void> => {
    try {
      const p = Bun.spawn(cmd, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      said.push(`$ ${cmd.join(' ')}\n${out}${err}`);
    } catch (e) {
      said.push(`$ ${cmd.join(' ')}\n${e instanceof Error ? e.message : String(e)}`);
    }
  };
  let ended = false;
  const all = (async () => {
    const from = performance.now();
    await say('sysctl', 'hw.ncpu', 'hw.memsize');
    for (const at of MOMENTS) {
      while (performance.now() - from < at * 1000) {
        if (ended) return;
        await Bun.sleep(200);
      }
      // One QEMU has the printer and both controller boards. The trial itself is a process of this too.
      const pids = [...processes().map((line) => line.trim().split(' ')[0]!), String(process.pid)];
      said.push(`== ${at} s: ${speed()}\n${processes().map((line) => line.trim().slice(0, 160)).join('\n')}\n${process.pid} the trial`);
      await say('ps', '-M', '-o', 'pid,pcpu,time', '-p', pids.join(','));
      await Promise.all(pids.map(async (pid) => {
        const file = join(home, `sample-${at}-${pid}.txt`);
        await say('sample', pid, String(SAMPLE_S), '-file', file);
        if (!existsSync(file)) return;
        const [graph = '', top = ''] = readFileSync(file, 'utf8').split('\nBinary Images:')[0]!.split('\nTotal number in stack');
        said.push(`-- ${pid} at ${at} s\n${mainCalls(graph).map((line) => line.slice(0, 200)).join('\n')}\nTotal number in stack${top}`);
      }));
      await say('ps', '-M', '-o', 'pid,pcpu,time', '-p', pids.join(','));
    }
  })();
  return async () => {
    ended = true;
    await all;
    return said.join('\n');
  };
}

/** From the start to the home screen and the end by `event`. `during` runs at the home screen. */
async function session(program: string, args: string[], event: Event, during: (run: Run) => Promise<void>): Promise<string> {
  const run = start(program, args);
  await until('the machine has power', run, READY_MS, () => /Open http:\S+/.test(run.text()));
  const [, page, port, token] = /Open (http:\S+?)#native=(\d+):([0-9a-f]+)/.exec(run.text()) ?? [];
  if (!page) throw new Error(`no address of the machine\n${run.text()}`);
  ok('the page answers', (await fetch(page)).status === 200);
  const live = new LiveClient(new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`));
  try {
    await until('the first state of the machine', run, END_MS, () => live.latest !== null);
    const [from, since] = [live.latest!.vtimeNs, performance.now()];
    const machineS = () => Number(live.latest!.vtimeNs - from) / 1e9;
    const speed = () => `${machineS().toFixed(0)} s of the machine in ${((performance.now() - since) / 1000).toFixed(0)} s`;
    const watched = SYSTEM === 'macos' && runs.length === 1 ? watch(speed) : null;
    if (watched) closing.push(watched);
    await until('the home screen', run, HOME_MS, () => {
      const now = live.latest!.vtimeNs;
      live.states.clear();
      return now - (live.screens.at(-1)?.ns ?? now) > SETTLED_NS && isHome(live.screen);
    }, speed);
    ok(`the home screen, ${speed()}`, true);
    // Its processes have to run until the last sample is written.
    await watched?.();
    await during(run);
  } finally {
    live.socket.close();
  }
  const text = run.text();
  const from = performance.now();
  run.send(event);
  if (!await ends(run, END_MS)) {
    throw new Error(`${event} does not end it. These run:\n${processes().join('\n')}\n${run.text()}`);
  }
  const took = `${((performance.now() - from) / 1000).toFixed(1)} s`;
  // Windows itself ends a program whose window is closed, after 5 s at the latest and with a code of its own.
  const cut = windows && event === 'a closed window';
  ok(`${event} ends it, code ${run.code()} after ${took}`, cut || run.code() === 0, run.text());
  let left = processes();
  for (let n = 0; n < 10 && left.length > 0; n++, left = processes()) await Bun.sleep(500);
  ok('no process of it is left', left.length === 0, left.join('\n'));
  if (!cut) ok('nothing of the run is left', files(/live-\d+-[^/\\]+$/).length === 0);
  return text;
}

async function main([first, native]: string[]): Promise<void> {
  if (!first) throw new Error('usage: try-native.ts PROGRAM [DIR]');
  console.log(`${systemName()}, ${cpus().length} processors ${cpus()[0]?.model ?? ''}, ${(totalmem() / 2 ** 30).toFixed(0)} GB`);
  const program = join(home, `ad5m-emulator${windows ? '.exe' : ''}`);
  copyFileSync(resolve(first), program);
  const version = Bun.spawnSync([program, '--version'], { env, timeout: 60_000 }).stdout.toString().trim().replace('ad5m-emulator ', '');
  const server = native === undefined ? undefined : serveRelease(resolve(native), version, 0, () => {});
  env['AD5M_RELEASES'] = server ? `http://127.0.0.1:${server.port}` : '';
  const print = join(home, 'a print, ä.gcode');
  writeFileSync(print, 'G28\nG1 X10 Y10 F3000\n');

  const one = await session(program, ['--port', '0', '--usb', print], 'Ctrl-C', async (run) => {
    await until('the firmware mounts the stick', run, END_MS, stickMounted);
    ok('the firmware has mounted the stick', true);
    // As machine.ts does every 5 s: QEMU must share its disk for that.
    const disk = openSync(keptIn(run.text())!, 'r+');
    const times = Array.from({ length: 5 }, () => {
      const from = performance.now();
      fdatasyncSync(disk);
      return (performance.now() - from).toFixed(1);
    });
    closeSync(disk);
    ok(`the disk can be flushed while the machine runs, ms: ${times.join(' ')}`, true);
  });
  ok('the stick has the file', /On the USB stick: .*\.gcode/.test(one), one);
  const kept = keptIn(one);
  ok('it names the kept disk', kept !== undefined && existsSync(kept), one);
  const name = Buffer.alloc(16);
  const seeded = openSync(kept!, 'r');
  readSync(seeded, name, 0, name.length, 73720 * 512);
  closeSync(seeded);
  // The firmware uses it and puts a new one there.
  ok('the disk has a random seed', name.toString('latin1') === 'AD5M-RANDOM-SEED');
  const factory = files(/[/\\]disk-[^/\\]+\.img$/);
  ok('there is one factory disk', factory.length === 1, factory.join('\n'));
  const pieces = changed(kept!, factory[0]!);
  ok(`the disk is saved, ${pieces} pieces of 4 MiB are different from the factory disk`, pieces > 0);

  const whole = (after: string) => {
    const all = fileSystems(kept!);
    const bad = all.filter((f) => f.errors > 0 || f.marked);
    ok(`${after}: ext4 has noted no error in its ${all.length} file systems`, all.length > 0 && bad.length === 0, JSON.stringify(bad));
    return JSON.stringify(all.map((f) => [f.partition, f.checked]));
  };
  let checked = whole('after Ctrl-C');
  for (const [which, event] of [['second', 'a closed window'], ['third', 'Ctrl-C']] as const) {
    const text = await session(program, ['--port', '0'], event, async () => {});
    ok(`the ${which} start goes on with the disk`, text.includes('Going on with the disk'), text);
    const now = whole(`after the ${which} start`);
    // Not a fault by itself: the firmware can check its disk at each start.
    console.log(`    a whole disk check in that start: ${now === checked ? 'no' : `yes, partition and time ${checked} -> ${now}`}`);
    checked = now;
  }
  await server?.stop(true);
}

let failed = false;
try {
  await main(process.argv.slice(2));
} catch (e) {
  failed = true;
  console.error(`failed  ${e instanceof Error ? e.message : String(e)}`);
}
for (const text of closing) console.log(`${await text()}\n`);
for (const run of runs) run.kill();
// Windows does not delete what a process still uses, and that can take a moment to end.
for (const end = Date.now() + 30_000; existsSync(top); await Bun.sleep(500)) {
  try {
    rmSync(top, { recursive: true, force: true });
  } catch (e) {
    if (Date.now() < end) continue;
    failed = true;
    console.error(`failed  the directory of the trial is still in use: ${e instanceof Error ? e.message : String(e)}\n${processes().join('\n')}`);
    break;
  }
}
if (!existsSync(top)) console.log('ok  the directory of the trial is deleted');
process.exit(failed ? 1 : 0);
