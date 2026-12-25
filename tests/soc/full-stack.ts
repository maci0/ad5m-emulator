// Runs the full stock stack until a virtual time and saves what it did.
//
// Usage: full-stack.ts --disk emmc.img --until 700 --out DIR [options] [T:CMD...]
//   --kernel uImage --dtb sunxi.dtb --mcus CONTROL_DIR --iap BOOTLOADER   needed
//   --qemu FILE    default build/native/qemu-system-arm, with qemu-img beside it
//   --icount ARGS  default shift=1,sleep=off; "off" is wall-clock time
//   --until S      virtual s, default 700    --limit S   wall s, default 600
//   --shot S       a picture at that time, again for more; default 5 s before the end
//   --tap T:X,Y    press for 0.3 virtual s at T
//   --query N      ask klippy every N virtual s
//   --qemu-arg ARG
//
// Writes to DIR: console.log, qemu.err, printer.log (klippy's log, read from the
// overlay after the run), deposits.bin (raw Ad5mDepRecord structs, for
// tools/verify/compare-motion.ts), screen-<s>.png at each --shot time, and
// rate.csv with wall seconds, virtual seconds and executed insns. The disk is
// opened through an overlay and is not changed.
//
// Each CMD runs in a root shell on the serial console from virtual second T on.
// The stock image has a root password, so they need an image without one. With
// --query klippy is asked for its state and temperatures through the same shell,
// because it logs no statistics when idle. The last query comes 20 s before the
// end and is followed by sync.
// SPDX-License-Identifier: GPL-2.0-or-later

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { placeOf } from '../../tools/image/geometry.ts';
import { AD5M_DEP_RECORD_SIZE, AD5M_DEP_RING_LEN } from '../../web/src/twin/layout.gen.ts';
import { numberFrom, parse, run, UsageError } from '../../tools/image/args.ts';
import { mustRun, start, stop } from '../lib/child.ts';
import { Console } from '../lib/console.ts';
import { controllers } from '../lib/controllers.ts';
import { QEMU } from '../lib/paths.ts';
import { Qmp } from '../lib/qmp.ts';
import { Twin } from '../lib/twin.ts';
import { now } from '../lib/wait.ts';

const PYTHON = '/opt/Python-3.7.11/bin/python3.7';
const LOG = '/logFiles/printer.log';

export interface Options {
  kernel: string; dtb: string; disk: string; mcus: string; iap: string; out: string;
  qemu?: string; icount?: string; until?: number; limit?: number; query?: number;
  shots?: number[]; taps?: { at: number; x: number; y: number }[]; commands?: { at: number; line: string }[]; qemuArgs?: string[];
}

/** Presses or releases the 800x480 panel. */
export async function touch(qmp: Qmp, x: number, y: number, down: boolean): Promise<void> {
  const axis = (name: string, v: number, last: number) => ({ type: 'abs', data: { axis: name, value: Math.floor((v * 32767) / last) } });
  await qmp.call('input-send-event', { events: [axis('x', x, 799), axis('y', y, 479), { type: 'btn', data: { button: 'left', down } }] });
}

function tool(command: string[], seconds: number, fine: readonly number[] = [0]): void {
  const { exitCode, signalCode, stderr } = Bun.spawnSync(command, { timeout: seconds * 1000, stdout: 'ignore', stderr: 'pipe' });
  if (exitCode === null || !fine.includes(exitCode)) throw new Error(`${command[0]} ended with ${exitCode ?? signalCode}: ${stderr.toString().trim()}`);
}

/** Copies klippy's log out of the data partition of a stopped machine. */
export function saveLog(qemuImg: string, disk: string, out: string): string {
  const [log, part] = [join(out, 'printer.log'), join(out, 'udisk.raw')];
  rmSync(log, { force: true });
  const { offset, size } = placeOf('UDISK');
  const image = `driver=raw,offset=${offset},size=${size},file.driver=qcow2,file.file.driver=file,file.file.filename=${disk}`;
  tool([qemuImg, 'convert', '-U', '--image-opts', '-O', 'raw', image, part], 120);
  // The machine was switched off: replay the journal. 1 is "corrected".
  tool(['e2fsck', '-fy', part], 60, [0, 1]);
  tool(['debugfs', '-R', `dump ${LOG} ${log}`, part], 60);
  rmSync(part);
  return log;
}

/** Writes the deposition ring; it must not have wrapped. */
function saveDeposits(twin: Twin, count: number, out: string): string[] {
  const at = twin.head.off_dep_ring;
  writeFileSync(join(out, 'deposits.bin'), twin.bytes.subarray(at, at + Math.min(count, AD5M_DEP_RING_LEN) * AD5M_DEP_RECORD_SIZE));
  return count > AD5M_DEP_RING_LEN ? [`${count} deposits do not fit in the ring`] : [];
}

/** Reasons why the machine did not run until its end. `ended`: the exit code or signal of QEMU. */
export function unfinished(at: number, until: number, ended: number | string | null): string[] {
  if (ended !== null) return [`QEMU ended by itself at ${at.toFixed(1)} s, exit ${ended}`];
  return at < until ? [`cut off by --limit at ${at.toFixed(1)} of ${until.toFixed(1)} s`] : [];
}

interface Reply { state?: string; status?: { extruder: { temperature: number }; heater_bed: { temperature: number } } }

/** Reasons why the run does not count, from klippy's log and answers. */
export function verdict(log: string, console_: string, asked: boolean, heatersOff = true): string[] {
  const faults = ["Configured MCU 'mcu'", "Configured MCU 'eboard'"].filter((want) => !log.includes(want)).map((want) => `no '${want}' in klippy's log`);
  faults.push(...(log.match(/^.*(?:MCU .* shutdown|Timer too close|Lost comm|Transition to shutdown).*$/gm) ?? []));
  const stats = log.match(/^Stats .*$/gm)?.at(-1) ?? '';
  const clocks = [...stats.matchAll(/ freq=(\d+)/g)].map((m) => Number(m[1]));
  console.log(`MCU clocks against the guest clock: ${clocks} Hz`);
  if (clocks.length !== 2 || clocks.some((f) => Math.abs(f - 144e6) > 144e6 / 1000)) faults.push('an MCU clock is more than 0.1 % off 144 MHz');
  if (!asked) return faults;
  const answers = [...console_.matchAll(/^KLIPPY (\{.*\})\s*$/gm)].map((m) => JSON.parse(m[1]!) as Reply);
  const states = answers.flatMap((a) => a.state ?? []);
  const temperatures = answers.flatMap((a) => (a.status ? [[a.status.extruder.temperature, a.status.heater_bed.temperature]] : []));
  console.log(`klippy states: ${states}\nextruder, bed: ${temperatures.map((pair) => `(${pair.join(', ')})`).join(', ')}`);
  if (!states.length || states.length !== temperatures.length || states.some((s) => s !== 'ready')) faults.push('klippy was not ready at each question');
  if (heatersOff && temperatures.flat().some((t) => !(t > 15 && t < 40))) faults.push('a temperature is outside 15 to 40 C');
  return faults;
}

/** What a run may do beside the options, until it returns or the machine ends. */
export type Visit = (machine: { qmp: Qmp; twin: Twin; until: (virtual: number) => Promise<void> }) => Promise<void>;

/** The faults of the run; none is a pass. */
export async function fullStack(o: Options, visit?: Visit): Promise<string[]> {
  const { until = 700, limit = 600, query = 0, qemu = QEMU, icount = 'shift=1,sleep=off', taps = [] } = o;
  const out = resolve(o.out);
  mkdirSync(out, { recursive: true });
  const [disk, sock, region, serial] = ['disk.qcow2', 'qmp.sock', 'twin', 'con.sock'].map((name) => join(out, name)) as [string, string, string, string];
  for (const file of [disk, sock, region, serial, join(out, 'console.log')]) rmSync(file, { force: true });
  // scripts/build-native.sh builds both.
  const qemuImg = join(dirname(qemu), 'qemu-img');
  tool([qemuImg, 'create', '-q', '-f', 'qcow2', '-F', 'raw', '-b', resolve(o.disk), disk], 60);

  const commands = [...(o.commands ?? [])];
  if (query) {
    const code = readFileSync(join(import.meta.dir, 'klippy_query.py')).toString('base64');
    commands.push({ at: 60, line: `${PYTHON} -c "import base64;open('/tmp/q.py','wb').write(base64.b64decode('${code}'))"` });
    for (let at = Math.max(query, 61); at < until - 20; at += query) commands.push({ at, line: `${PYTHON} /tmp/q.py` });
    commands.push({ at: until - 20, line: `${PYTHON} /tmp/q.py; sync` });
  }
  commands.sort((a, b) => a.at - b.at);

  const child = start([
    qemu, '-M', `ad5m,twin=${region},${controllers(o.mcus, o.iap)}`,
    '-kernel', o.kernel, '-dtb', o.dtb, '-drive', `if=sd,index=0,format=qcow2,file=${disk}`, '-display', 'none', '-monitor', 'none', '-nic', 'none',
    '-qmp', `unix:${sock},server=on,wait=off`, '-chardev', `socket,id=con,path=${serial},server=on,wait=off,logfile=${out}/console.log`, '-serial', 'chardev:con',
    ...(icount === 'off' ? [] : ['-icount', icount]), ...(o.qemuArgs ?? []),
  ], { stderr: Bun.file(join(out, 'qemu.err')) });

  const began = now();
  const alive = mustRun(child);
  let faults: string[];
  let twin: Twin;
  let virtual = 0;
  let over = false;
  let visiting = visit !== undefined;
  let begun = 0;
  try {
    const qmp = await Qmp.open(sock, 60, alive);
    const con = await Console.open(serial, now, alive);
    twin = await Twin.open(region, 10, alive);
    const clock = (): number => twin.vtime() / 1e9;
    /** False if the run is over before that time. */
    const reached = async (at: number): Promise<boolean> => {
      while (clock() < at && !over) await Bun.sleep(20);
      return !over;
    };
    const rest = (): number => Math.max(1, limit - (now() - began));
    const jobs = [
      ...(o.shots?.length ? o.shots : [until - 5]).map(async (at) => {
        if (await reached(at)) await qmp.call('screendump', { filename: join(out, `screen-${at.toFixed(0)}.png`), format: 'png' });
      }),
      ...taps.flatMap(({ at, x, y }) => [true, false].map(async (down) => {
        if (await reached(down ? at : at + 0.3)) await touch(qmp, x, y, down);
      })),
      (async () => {
        if (!commands.length) return;
        await con.expect(/login:/, rest());
        con.send('root\n');
        await con.shell(rest());
        for (const { at, line } of commands) {
          if (!(await reached(at))) return;
          begun++;
          await con.run(line, rest());
        }
      })(),
      (async () => {
        await visit?.({ qmp, twin, until: async (at) => {
          if (!(await reached(at))) throw new Error('the machine has gone');
        } });
        visiting = false;
      })(),
    ];
    // The first failure ends the run; the others end when it is over.
    let failure: unknown;
    for (const job of jobs) job.catch((e: unknown) => (failure ??= e));

    let insns = 0;
    let next = 0;
    writeFileSync(join(out, 'rate.csv'), '');
    while (child.exitCode === null && child.signalCode === null) {
      ({ insns_total: insns } = await twin.state());
      virtual = clock();
      const wall = now() - began;
      if (wall >= next) {
        appendFileSync(join(out, 'rate.csv'), `${wall.toFixed(1)},${virtual.toFixed(3)},${insns}\n`);
        next = wall + 2;
      }
      if (failure || virtual >= until || wall >= limit) break;
      await Bun.sleep(50);
    }
    over = true;
    const ended = child.exitCode ?? child.signalCode;
    console.log(`wall ${(now() - began).toFixed(0)} s, virtual ${virtual.toFixed(1)} s, ${(insns / Math.max(virtual, 1e-9) / 1e6).toFixed(1)} M insns/s, exit ${ended}`);
    faults = unfinished(virtual, until, ended);
    if (failure && ended === null) throw failure;
    if (begun < commands.length) faults.push(`${commands.length - begun} of ${commands.length} commands did not run`);
    if (visiting) faults.push('the machine ended before the test did');
    con.close();
    qmp.close();
  } finally {
    over = true;
    await stop(child, 20);
  }
  const log = saveLog(qemuImg, disk, out);
  rmSync(disk);
  faults.push(...verdict(existsSync(log) ? readFileSync(log, 'utf8') : '', readFileSync(join(out, 'console.log'), 'utf8').replaceAll('\r', ''), query > 0, !taps.length));
  faults.push(...saveDeposits(twin, (await twin.state()).dep_head, out));
  return faults;
}

/** From a command line. */
export function options(args: string[]): Options {
  const { values: v, positionals } = parse({
    args,
    allowPositionals: true,
    options: {
      qemu: { type: 'string' }, kernel: { type: 'string' }, dtb: { type: 'string' }, disk: { type: 'string' }, mcus: { type: 'string' }, iap: { type: 'string' },
      icount: { type: 'string' }, until: { type: 'string' }, limit: { type: 'string' }, query: { type: 'string' }, out: { type: 'string', default: '' },
      shot: { type: 'string', multiple: true }, tap: { type: 'string', multiple: true }, 'qemu-arg': { type: 'string', multiple: true },
    },
  });
  const maybe = (text?: string): number | undefined => (text === undefined ? undefined : numberFrom(text));
  const { kernel, dtb, disk, mcus, iap } = v;
  if (!kernel || !dtb || !disk || !mcus || !iap) throw new UsageError('needed: --kernel, --dtb, --disk, --mcus, --iap');
  return {
    kernel, dtb, disk, mcus, iap, out: v.out, qemu: v.qemu, icount: v.icount, until: maybe(v.until), limit: maybe(v.limit), query: maybe(v.query),
    shots: v.shot?.map(numberFrom), qemuArgs: v['qemu-arg'],
    taps: v.tap?.map((tap) => {
      const [at, x, y] = tap.split(/[:,]/).map(numberFrom);
      return { at: at!, x: x!, y: y! };
    }),
    commands: positionals.map((text) => {
      const [, at, line] = /^([^:]*):([^]*)$/.exec(text) ?? [];
      return { at: numberFrom(at ?? ''), line: line! };
    }),
  };
}

if (import.meta.main) {
  await run('usage: bun tests/soc/full-stack.ts --disk FILE --out DIR --kernel FILE --dtb FILE --mcus DIR --iap FILE [options] [T:CMD...]; the options are at the top of the file', async (args) => {
    const o = options(args);
    if (!o.out) throw new UsageError('--out is needed');
    // The query script is written at 60 s, the last question comes at the end.
    if (o.query && (o.until ?? 700) < 85) throw new UsageError('--query needs --until 85 or more');
    const faults = await fullStack(o);
    console.log(faults.length ? faults.join('\n') : 'PASS');
    return faults.length ? 1 : 0;
  });
}
