// A whole print in the browser, as a visitor starts it: touches only, so the
// disk may have a root password. The first file of the list is printed until
// the screen says "Printing completed". Then the records of the nozzle and the
// disk come out of the browser: klippy's log must show the end of the print and
// no shutdown, and compare-motion.ts gives the distance from the G-code.
// Usage: bun wasm/test/print.ts DISK OUT_DIR
//   DISK is a raw eMMC image and is only read. OUT_DIR gets pictures, records
//   and vendor files: keep it in .scratch.
// BUILD, LIMIT and BROWSER are as in printer.ts. TURBO=1 skips idle time.
// SPDX-License-Identifier: GPL-2.0-or-later
import { mkdirSync } from 'node:fs';
import { loadavg } from 'node:os';
import { isHome, isPrintDone } from '../../web/src/twin/chapters';
import { DEFAULT_ICOUNT } from '../../web/src/vm/ad5m';
import { checker } from './check-disk';
import { type Command, ppm, type Report, runVm } from './run';

const [disk, out] = process.argv.slice(2);
if (!disk || !out) throw new Error('usage: bun wasm/test/print.ts DISK OUT_DIR');
const env = process.env;
const root = new URL('../..', import.meta.url).pathname;
mkdirSync(out, { recursive: true });

/** The disk writes its last pages some seconds after the print. */
const TAIL_S = 40;
const vtime = (r: Report) => r.clocks?.vtimeS ?? 0;
const say = (what: string, r: Report) => console.log(`${what}: ${(r.t / 1000).toFixed(0)} s wall, ${vtime(r).toFixed(1)} s virtual, load ${loadavg()[0]?.toFixed(0)}`);

let screen: Uint8ClampedArray | null = null;
const files = new Map<string, Uint8Array>();
type Step = { name: string; send?: Command; until: (r: Report) => boolean };
function pause(seconds: number): Step {
  let from = 0;
  return { name: '', until: (r) => { from ||= vtime(r); return vtime(r) - from >= seconds; } };
}
const picture = (name: string): Step => ({
  name, until: () => { if (screen) void Bun.write(`${out}/${name.replaceAll(' ', '-')}.ppm`, ppm(new Uint8Array(screen.buffer))); return true; },
});
const tap = (name: string, x: number, y: number): Step[] => [
  { name, send: { do: 'touch', x, y, down: true }, until: () => true }, pause(0.4),
  { name: '', send: { do: 'touch', x, y, down: false }, until: () => true }, pause(5),
];
let began: Report | null = null;
let ended: Report | null = null;
const steps: Step[] = [
  { name: 'Klipper has both boards', until: (r) => (r.snapshot?.stage ?? 0) >= 7 }, pause(8),
  { name: 'home screen', until: () => screen !== null && isHome(screen) },
  { name: 'real time from here', send: { do: 'turbo', on: env.TURBO === '1' }, until: () => true }, pause(5),
  ...tap('list of files', 40, 176), ...tap('first file', 180, 200), picture('file'), ...tap('print', 430, 404),
  { name: 'nozzle hot', until: (r) => (r.snapshot?.hotend ?? 0) > 200 }, picture('heating'),
  { name: 'Printing completed', until: () => screen !== null && isPrintDone(screen) }, picture('completed'),
  { name: 'end', until: (r) => { ended = r; return true; } }, pause(TAIL_S),
  { name: 'records', send: { do: 'deposits' }, until: () => files.has('deposits') },
  { name: 'disk', send: { do: 'export', after: 0, fresh: true }, until: () => files.has('index') },
];
let at = 0;
let sent = false;
let told = 0;
let polled = 0;
let failure = 'time limit';
let last: Report | null = null;
const ok = await runVm({
  build: env.BUILD ?? 'build/wasm', args: [], disk, printer: { icount: DEFAULT_ICOUNT }, stored: 'print', deposits: true, turbo: true,
  files: { '/eboard-boot.bin': `${root}build/iap/eboard_iap_64k.bin` },
  limitMs: Number(env.LIMIT ?? 3600) * 1000,
  onExport(name, bytes) { files.set(name, bytes); },
  onShot(rgba) { screen = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength); },
  onReport(r) {
    const s = steps[at];
    if (r.phase === 'error' || r.dropped > 0) {
      failure = r.phase === 'error' ? `QEMU stopped\n${r.log}` : `${r.dropped} records lost`;
      return 'stop';
    }
    if (!s) return 'stop';
    if (r.clocks) last = r;
    if (vtime(r) - told >= 60) {
      told = vtime(r);
      say(`  height ${r.snapshot?.z.toFixed(2)} mm, filament ${r.snapshot?.filament.toFixed(0)} mm, nozzle ${r.snapshot?.hotend.toFixed(0)} C`, r);
    }
    if (s.send && !sent) { sent = true; return s.send; }
    // A picture every two seconds.
    if (!s.until(r)) return ++polled % 8 === 0 && !files.has('deposits') ? { do: 'shot' } : undefined;
    if (s.name) say(s.name, r);
    if (s.name === 'print') began = r;
    sent = false;
    return ++at === steps.length ? 'stop' : undefined;
  },
});
const [from, to] = [began as Report | null, (ended ?? last) as Report | null];
if (from && to) console.log(`print: ${(vtime(to) - vtime(from)).toFixed(0)} s virtual in ${((to.t - from.t) / 1000).toFixed(0)} s wall, ratio ${((vtime(to) - vtime(from)) / (to.t - from.t) * 1000).toFixed(2)}`);
if (!ok || at < steps.length) {
  if (screen) await Bun.write(`${out}/last.ppm`, ppm(new Uint8Array((screen as Uint8ClampedArray).buffer)));
  console.log(`FAIL at ${steps[at]?.name || 'a pause'}: ${failure}`);
  process.exit(1);
}

await Bun.write(`${out}/deposits.bin`, files.get('deposits')!);
await checker(disk, out)(files.get('data')!, files.get('index')!);
const run = (command: string[]) => {
  const r = Bun.spawnSync(command, { timeout: 120_000 });
  return { text: r.stdout.toString() + r.stderr.toString(), code: r.exitCode };
};
const take = (part: string, path: string, name: string) => run(['debugfs', '-R', `dump ${path} ${out}/${name}`, `${out}/${part}.img`]);
take('UDISK', '/logFiles/printer.log', 'printer.log');
take('UDISK', '/Cube-PLA-Test.gx', 'print.gx');
for (const name of ['printer.base.cfg', 'printer.cfg']) take('rootfs', `/opt/config/${name}`, name);
const log = await Bun.file(`${out}/printer.log`).text();
const wrong = log.match(/^.*(Timer too close|shutdown(?!_value)|Lost communication|Transition to).*$/gmi) ?? [];
console.log(`klippy's log: ${log.split('\n').length} lines, ${/Finished SD card print/.test(log) ? 'print finished' : 'NO end of a print'}, ${wrong.length ? `WRONG: ${wrong.slice(0, 5).join(' | ')}` : 'no shutdown'}`);
const motion = run(['bun', `${root}tools/verify/compare-motion.ts`, '--gcode', `${out}/print.gx`, '--config', `${out}/printer.base.cfg`, '--config', `${out}/printer.cfg`, '--deposits', `${out}/deposits.bin`]);
console.log(motion.text);
const good = motion.code === 0 && wrong.length === 0 && /Finished SD card print/.test(log);
console.log(good ? 'PASS' : 'FAIL');
process.exit(good ? 0 : 1);
