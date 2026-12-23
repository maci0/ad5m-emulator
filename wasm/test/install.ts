// Installs an update or Forge-X from a USB stick that is in before power on,
// follows the reset at its end, and measures time and space.
// Usage: bun wasm/test/install.ts DISK PACKAGE
//   DISK is a raw eMMC image, PACKAGE a .tgz for the printer, under the name
//   that its updater looks for. Screens go to .scratch/install.
// When nothing was written for 40 virtual seconds the installer has ended: the
// stick is pulled and TOUCH=X,Y (the button "Reboot" of Forge-X) is touched, or
// without TOUCH the power is cut.
// BUILD and LIMIT are as in printer.ts. KILL=SECONDS ends the page so long
// after the installer began to write; the disk is then checked like in disk.ts.
// SPDX-License-Identifier: GPL-2.0-or-later
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { basename } from 'node:path';
import { DEFAULT_ICOUNT } from '../../web/src/vm/ad5m';
import { checker } from './check-disk';
import { type Command, type Report, ppm, runVm } from './run';

const [disk, file] = process.argv.slice(2);
if (!disk || !file) throw new Error('usage: bun wasm/test/install.ts DISK PACKAGE');
const env = process.env;
const root = new URL('../..', import.meta.url).pathname;
const out = `${root}.scratch/install`;
mkdirSync(out, { recursive: true });
const kill = env.KILL === undefined ? null : Number(env.KILL);
const check = kill === null ? null : checker(disk, out);

const say = (what: string, r: Report) => console.log(`${what}: ${(r.t / 1000).toFixed(0)} s wall, ${(r.clocks?.vtimeS ?? 0).toFixed(0)} s virtual, ` +
  `${(r.diskStored / 1e6).toFixed(0)} MB stored, load ${loadavg()[0]?.toFixed(0)}`);
let plugged = false;
let stage = 0;
let highest = 0;
let starts = 1;
let told = 0;
let shots = 0;
let failure = '';
let killAt = 0;
let ending = false;
let data: Uint8Array | null = null;
let checked: Promise<void> | null = null;
let console_ = '';
const touch = env.TOUCH?.split(',').map(Number);
let quiet = { bytes: 0, since: 0 };
let after: Command[] = [];
let ended = false;
const ok = await runVm({
  build: env.BUILD ?? 'build/wasm', args: [], disk, printer: { icount: env.ICOUNT ?? DEFAULT_ICOUNT }, stored: 'install', stick: file,
  files: { '/eboard-boot.bin': `${root}build/iap/eboard_iap_64k.bin` },
  limitMs: Number(env.LIMIT ?? 1500) * 1000, turbo: true,
  onShot(rgba) { writeFileSync(`${out}/${String(shots++).padStart(2, '0')}.ppm`, ppm(rgba)); },
  onExport(name, bytes) {
    if (name === 'data') data = bytes;
    else if (data) checked = check!(data, bytes).then(() => console.log('killed: e2fsck finds no damage'), (e: unknown) => { failure = String(e); });
  },
  onReport(r): Command | 'stop' | undefined {
    if (checked) return 'stop';
    console_ += r.console;
    if (r.phase === 'error' || (r.usb && !['plugged', 'unplugged'].includes(r.usb))) { failure = `${r.usb}\n${r.log}`; return 'stop'; }
    if (r.log) process.stdout.write(r.log);
    if (r.phase !== 'running' || ending) return undefined;
    if (!plugged) { plugged = true; return { do: 'plug', name: basename(file) }; }
    const now = r.snapshot?.stage ?? 0;
    if (now < stage) { say(`reset ${starts++}`, r); highest = 0; }
    if (now > highest) { highest = now; say(`start ${starts}, stage ${now}`, r); }
    stage = now;
    if (kill !== null) {
      if (!killAt && r.diskStored > 20e6) killAt = r.t + kill * 1000;
      if (killAt && r.t >= killAt) { ending = true; say('killed', r); return { do: 'export', after: 0, fresh: true }; }
      if (starts > 1) { failure = 'the install ended first'; return 'stop'; }
    }
    const v = r.clocks?.vtimeS ?? 0;
    if (Math.abs(r.diskStored - quiet.bytes) > 500_000) quiet = { bytes: r.diskStored, since: v };
    if (!ended && r.diskStored > 50e6 && v - quiet.since > 40) {
      ended = true;
      say('nothing more is written', r);
      after = [{ do: 'shot' }, { do: 'unplug' }, ...(touch ? [
        { do: 'touch' as const, x: touch[0] ?? 0, y: touch[1] ?? 0, down: true }, { do: 'touch' as const, x: touch[0] ?? 0, y: touch[1] ?? 0, down: false },
      ] : [{ do: 'restart' as const }])];
    }
    const next = after.shift();
    if (next) return next;
    if (starts > 1 && now >= 7) { say('Klipper has the boards after the install', r); return 'stop'; }
    if (r.t > told) { told = r.t + 60_000; say('', r); return { do: 'shot' }; }
    return undefined;
  },
});
await checked;
writeFileSync(`${out}/console.log`, console_);
console.log(failure || (ok ? 'installed' : 'time limit'));
process.exit(ok && !failure ? 0 : 1);
