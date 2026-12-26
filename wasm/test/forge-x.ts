// Installs Forge-X from a USB stick as the owner of a new printer does, records
// what enters the machine, and repeats that run: the same build, clock and
// inputs have to give the same states up to the restarted printer.
// Usage:
//   bun wasm/test/forge-x.ts record DISK PACKAGE OUT.json
//   bun wasm/test/forge-x.ts replay DISK PACKAGE IN.json OUT.json
//   bun wasm/test/forge-x.ts compare A.json B.json
// DISK is the raw image that tools/local.ts makes, PACKAGE the .tgz of Forge-X.
// The printer is a new one: options of start-options.ts, storage in the browser.
// The page also gives a new disk a random seed; here DISK has one if its maker
// wrote it (seedSector() in seed.ts).
// record: official start, stick in, restart, install, stick out, restart, first
// start of Forge-X until Klipper has the boards and a minute more. The second
// restart is the button REBOOT on the display. A digest of the machine every 20
// virtual seconds and at each step; screens go to OUT.json-NN.ppm.
// replay takes the inputs of IN at their virtual times and goes on after a
// difference. It stops at once if its start options are not those of IN, and
// compare stops if those of A and B differ. To compare two runs of another
// build, replay IN twice, also side by side, and compare the two OUT.
// A run fails if its last start did not have Forge-X on the disk or Klipper did
// not get the boards: look at the last screen and OUT.json.log, the console, too.
// The last line of a run is the SHA-256 of all blocks that the printer wrote.
// SHORT=SECONDS ends so many virtual seconds after the restart with the stick
// in, with a digest at every one, and expects no installed Forge-X. TIMED=0
// leaves out the transfer times and the heat, for a build without them. PARTS=1
// prints the digest of each part of the machine.
// KEEP=DIR also writes what the printer stored there, data and index file.
// BUILD, LIMIT and BROWSER are as in printer.ts.
// SPDX-License-Identifier: GPL-2.0-or-later
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { basename } from 'node:path';
import { DiskChanges } from '../../web/src/disk/changes';
import { CARD_BYTES, DEFAULT_ICOUNT } from '../../web/src/vm/ad5m';
import { memory } from './check-disk';
import { type Command, type Report, type WireReplay, ppm, runVm } from './run';
import { checkRecording, startOf, textOf } from './start-options';

interface Run { startTime: number; /** As textOf() in start-options.ts. */ start: string; replay: WireReplay; digests: string[]; disk: string }

const START = Date.UTC(2026, 11, 25, 12);
const EVERY_S = 20;
/** Without a write for so long the installer has ended. */
const QUIET_S = 40;
/** In the last picture of the installer of 1.4.2. */
const REBOOT = { x: 400, y: 381 };
const BLOCK = 2048;
const [mode, ...rest] = process.argv.slice(2);
const env = process.env;
const short = Number(env.SHORT ?? 0);
const root = new URL('../..', import.meta.url).pathname;
const load = (path: string) => Bun.file(path).json() as Promise<Run>;

/** Prints the first difference. */
function same(a: Run, b: Run): boolean {
  const at = a.digests.findIndex((d, i) => d !== b.digests[i]);
  if (at >= 0) console.log(`DIFFERS at digest ${at + 1} of ${a.digests.length}: ${a.digests[at]} and ${b.digests[at] ?? 'none'}`);
  else if (a.digests.length !== b.digests.length) console.log(`DIFFERS: ${a.digests.length} and ${b.digests.length} digests`);
  else if (a.disk !== b.disk) console.log('DIFFERS: what the printer wrote to its disk');
  else console.log(`EQUAL: ${a.digests.length} states and the disk`);
  return at < 0 && a.digests.length === b.digests.length && a.disk === b.disk;
}

if (mode === 'compare') {
  const [a, b] = rest;
  if (!a || !b) throw new Error('usage: see the head of wasm/test/forge-x.ts');
  const [one, two] = [await load(a), await load(b)];
  if (one.start !== two.start) throw new Error(`${a} was started with ${one.start}, ${b} with ${two.start}: they cannot be compared`);
  process.exit(same(one, two) ? 0 : 1);
}
const [disk, file, ...paths] = rest;
const out = paths.at(-1);
const from = mode === 'replay' && paths.length === 2 ? await load(paths[0] ?? '') : null;
if (!disk || !file || !out || (mode !== 'record' && !from)) throw new Error('usage: see the head of wasm/test/forge-x.ts');
const build = env.BUILD ?? 'build/wasm';
const start = startOf(build);
if (env.TIMED === '0') delete start.timed;
if (from) checkRecording(paths[0] ?? '', from.start, start);

let last: Report | null = null;
let command: Command | undefined;
let wake: ((r: Report) => void) | null = null;
let failure = '';
const say = (what: string) => {
  if (last) console.log(`${what}: ${(last.t / 1000).toFixed(0)} s wall, ${(last.clocks?.vtimeS ?? 0).toFixed(1)} s virtual, ${(last.diskStored / 1e6).toFixed(0)} MB, load ${loadavg()[0]?.toFixed(1)}`);
};
/** The first report that `ok` accepts, after `send` went out. */
async function until(ok: (r: Report) => boolean, send?: Command): Promise<Report> {
  command = send;
  for (;;) {
    const r = await new Promise<Report>((resolve) => { wake = resolve; });
    if (command === undefined && ok(r)) return r;
  }
}
const vtime = (r: Report) => r.clocks?.vtimeS ?? 0;
const stage = (r: Report) => r.snapshot?.stage ?? 0;
const now = () => (last ? vtime(last) : 0);
async function digest(name: string): Promise<void> {
  const had = last?.digests.length ?? 0;
  const r = await until((n) => n.digests.length > had, { do: 'digest' });
  say(`${name} ${r.digests.at(-1)}`);
}
async function wait(seconds: number): Promise<void> {
  const end = now() + seconds;
  await until((r) => vtime(r) >= end);
}
/** Digests on the way until `ok`. */
async function follow(name: string, limitS: number, ok: (r: Report) => boolean): Promise<void> {
  const end = now() + limitS;
  for (;;) {
    const next = now() + EVERY_S;
    const r = await until((n) => ok(n) || vtime(n) >= next);
    if (ok(r)) return;
    if (vtime(r) > end) throw new Error(`${name}: not reached in ${limitS} virtual s`);
    await digest(name);
  }
}

async function record(package_: string): Promise<void> {
  await follow('official start', 300, (r) => stage(r) >= 7);
  // It writes the printer.cfg that the installer needs.
  await wait(20);
  await until(() => true, { do: 'shot' });
  await digest('official software');
  await until((r) => r.usb === 'plugged', { do: 'plug', name: basename(package_) });
  await wait(5);
  await digest('stick in');
  await until((r) => stage(r) < 4, { do: 'restart' });
  for (let i = 0; i < short; i++) {
    await wait(1);
    await digest('after the restart');
  }
  if (short) {
    await until((r) => r.phase === 'paused', { do: 'pause' });
    return digest('end');
  }
  const before = last?.diskStored ?? 0;
  let quiet = { bytes: before, since: now() };
  await follow('install', 900, (r) => {
    if (Math.abs(r.diskStored - quiet.bytes) > 500_000) quiet = { bytes: r.diskStored, since: vtime(r) };
    return r.diskStored - before > 300e6 && vtime(r) - quiet.since > QUIET_S;
  });
  await until(() => true, { do: 'shot' });
  await digest('installed');
  await until((r) => r.usb === 'unplugged', { do: 'unplug' });
  await wait(3);
  await digest('stick out');
  await until(() => true, { do: 'touch', ...REBOOT, down: true });
  await wait(0.3);
  await until(() => true, { do: 'touch', ...REBOOT, down: false });
  await follow('reboot', 60, (r) => stage(r) < 4);
  await follow('first start of Forge-X', 900, (r) => stage(r) >= 7);
  await digest('Klipper has the boards');
  const end = now() + 60;
  await follow('Forge-X', 120, (r) => vtime(r) >= end);
  await until(() => true, { do: 'shot' });
  // The end is a machine that stands, so that its disk is that of the last digest.
  await until((r) => r.phase === 'paused', { do: 'pause' });
  await digest('end');
}
async function replay(want: Run): Promise<void> {
  let seen = 0;
  while (seen < want.digests.length) {
    const r = await until((n) => n.digests.length > seen);
    for (; seen < r.digests.length; seen++) say(`${r.digests[seen]} ${r.digests[seen] === want.digests[seen] ? 'EQUAL' : 'DIFFERS'}`);
  }
  await until(() => true, { do: 'shot' });
}

let shots = 0;
let console_ = '';
const exported = new Map<string, Uint8Array>();
let stop = false;
void (from ? replay(from) : record(file)).then(() => { command = { do: 'export', after: 0, fresh: true }; }, (e: unknown) => {
  failure = e instanceof Error ? e.message : String(e);
  stop = true;
});
let final: Pick<Report, 'digests' | 'inputs'> = { digests: [], inputs: [] };
const ok = await runVm({
  build, start, args: [], disk, printer: { icount: env.ICOUNT ?? DEFAULT_ICOUNT }, stored: 'forge-x', stick: file,
  startTime: from?.startTime ?? START, ...(from && { replay: from.replay, plugged: basename(file) }), turbo: true,
  files: { '/eboard-boot.bin': `${root}build/iap/eboard_iap_64k.bin` },
  limitMs: Number(env.LIMIT ?? 5400) * 1000,
  onShot(rgba) { writeFileSync(`${out}-${String(shots++).padStart(2, '0')}.ppm`, ppm(rgba)); },
  onExport(name, bytes) {
    exported.set(name, bytes);
    stop = exported.size === 2;
  },
  onReport(r) {
    // After the export the page starts another machine.
    if (stop) return 'stop';
    if (exported.size > 0) return undefined;
    last = r;
    console_ += r.console;
    if (env.PARTS && r.log) process.stdout.write(r.log);
    else for (const [line] of r.log.matchAll(/^\[stick\].*$/gm)) console.log(line);
    if (r.phase === 'error' || r.log.includes('[page]') || (r.usb && !['plugged', 'unplugged'].includes(r.usb))) { failure = `${r.usb}\n${r.log}`; return 'stop'; }
    if (r.digests.length >= final.digests.length) final = { digests: r.digests, inputs: r.inputs };
    const c = command;
    command = undefined;
    if (c) return c;
    wake?.(r);
    return undefined;
  },
});
const [data, index] = ['data', 'index'].map((n) => exported.get(n));
let written = '';
if (data && index) {
  if (env.KEEP) await Promise.all([Bun.write(`${env.KEEP}/data`, data), Bun.write(`${env.KEEP}/index`, index)]);
  // By place on the disk: where the browser stored a block does not matter.
  const changes = new DiskChanges(memory(data), memory(index), CARD_BYTES);
  const hash = createHash('sha256');
  let blocks = 0;
  for (const block of [...changes.blocks()].sort((a, b) => a - b)) {
    hash.update(`${block} `).update(await changes.read(block, BLOCK, async (_, length) => new Uint8Array(length)));
    blocks++;
  }
  written = `${blocks} blocks ${hash.digest('hex')}`;
}
const times = final.digests.map((d) => d.split(' ')[0] ?? '');
const got: Run = {
  startTime: from?.startTime ?? START, start: textOf(start), digests: final.digests, disk: written,
  replay: from?.replay ?? { inputs: final.inputs, checks: times.slice(0, -1), until: times.at(-1) ?? '0' },
};
await Bun.write(out, JSON.stringify(got));
await Bun.write(`${out}.log`, console_);
const end = last as Report | null;
if (!failure && ok && !short && (!end?.forgeX || stage(end) < 7)) failure = `at the end: Forge-X ${end?.forgeX ?? 'not there'}, stage ${end ? stage(end) : 0}`;
if (failure || !ok || !written) {
  console.log(failure || (ok ? 'the disk did not come' : 'time limit'));
  process.exit(1);
}
console.log(`${got.digests.length} digests, ${got.replay.inputs.length} inputs, Forge-X ${end?.forgeX}, ${written}`);
process.exit(!from || same(from, got) ? 0 : 1);
