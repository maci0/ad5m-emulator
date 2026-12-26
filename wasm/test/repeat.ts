// Runs the printer, records what enters it, and compares the digest of its
// state with that of a second run that gets the same inputs at the same virtual
// times. Usage:
//   bun wasm/test/repeat.ts record DISK OUT.json [home|touch|held|print|restart|TIMES]
//   bun wasm/test/repeat.ts replay DISK IN.json
// record drives the machine as a visitor would, up to the named point, and
// takes digests on the way. TIMES (s,s,...) are digests without any input.
// replay exits with 1 at the first digest that differs. TURBO=0 keeps real time
// in record. PARTS=1 prints the digest of each part of the machine.
// held keeps a finger down over the first digest and lifts it as the page does
// after a load: with STATE that shows whether a loaded machine lets go of it.
// STATE=FILE: record saves the machine there after its first digest and goes on;
// replay continues from it and compares the later digests.
// CHECKS=0 compares the last state only: a stop must leave no trace.
// TB=MIB limits the buffer of translated code: how often it is emptied must not
// change the state. BUILD, LIMIT and BROWSER are as in printer.ts, START as in
// start-options.ts; replay takes the start options of the recording.
// SPDX-License-Identifier: GPL-2.0-or-later
import { loadavg } from 'node:os';
import { DEFAULT_ICOUNT } from '../../web/src/vm/ad5m';
import { type Command, type Report, type WireInput, type WireReplay, runVm } from './run';
import { parseStart, startOf, textOf, writeState } from './start-options';

interface Recording { startTime: number; /** As textOf() in start-options.ts. Missing: made before 25 December 2026, without any. */ start?: string; replay: WireReplay; digests: string[] }

const [mode, disk, file, goal = 'home'] = process.argv.slice(2);
if (!disk || !file || (mode !== 'record' && mode !== 'replay')) throw new Error('usage: see the head of wasm/test/repeat.ts');
const env = process.env;
const root = new URL('../..', import.meta.url).pathname;
const START = Date.UTC(2026, 11, 23, 12);
const stateFile = env.STATE;
const common = {
  build: env.BUILD ?? 'build/wasm', args: env.TB ? ['-accel', `tcg,tb-size=${env.TB}`] : [], disk,
  printer: { icount: env.ICOUNT ?? DEFAULT_ICOUNT },
  files: { '/eboard-boot.bin': `${root}build/iap/eboard_iap_64k.bin` },
  limitMs: Number(env.LIMIT ?? 240) * 1000,
};
const say = (what: string, r: Report) => {
  console.log(`${what}: ${(r.t / 1000).toFixed(1)} s wall, ${(r.clocks?.vtimeS ?? 0).toFixed(1)} s virtual, load ${loadavg()[0]?.toFixed(0)}`);
};
const parts = (r: Report) => { if (env.PARTS && r.log) process.stdout.write(r.log); };

type Step = { name: string; send?: Command; until: (r: Report) => boolean };
const save: Step[] = stateFile === undefined ? [] : [
  { name: 'pause', send: { do: 'pause' }, until: (r) => r.phase === 'paused' },
  { name: 'saved', send: { do: 'save', keep: true }, until: (r) => { if (r.stored < 0) throw new Error(r.log); return r.stored > 0; } },
  { name: 'goes on', send: { do: 'resume' }, until: (r) => r.phase === 'running' },
];
const vtime = (r: Report) => r.clocks?.vtimeS ?? 0;
let digests: string[] = [];
let inputs: WireInput[] = [];

function pause(seconds: number): Step {
  let from = 0;
  return { name: '', until: (r) => { from ||= vtime(r); return vtime(r) - from >= seconds; } };
}
function digest(name: string): Step {
  return { name: `digest ${name}`, send: { do: 'digest' }, until: (r) => r.digests.length > digests.length };
}
const tap = (name: string, x: number, y: number): Step[] => [
  { name, send: { do: 'touch', x, y, down: true }, until: () => true }, pause(0.3),
  { name: '', send: { do: 'touch', x, y, down: false }, until: () => true }, pause(5),
];

if (mode === 'record') {
  const home: Step[] = [
    { name: 'kernel', until: (r) => (r.snapshot?.stage ?? 0) >= 4 }, digest('kernel'),
    { name: 'UI draws', until: (r) => (r.snapshot?.stage ?? 0) >= 6 }, digest('UI'),
    { name: 'Klipper has both boards', until: (r) => (r.snapshot?.stage ?? 0) >= 7 }, digest('boards'),
    pause(8), digest('Klipper ready'),
  ];
  const touch: Step[] = [...tap('list of files', 40, 176), digest('list'), ...tap('first file', 180, 200), digest('file')];
  const print: Step[] = [
    ...tap('print', 430, 404), digest('started'),
    { name: 'nozzle hot', until: (r) => (r.snapshot?.hotend ?? 0) > 200 }, digest('hot'),
    { name: 'nozzle clean', until: (r) => (r.snapshot?.hotend ?? 999) < 150 },
    { name: 'hot for the print', until: (r) => (r.snapshot?.hotend ?? 0) > 210 }, digest('hot again'),
    pause(40), digest('printing'),
  ];
  const restart: Step[] = [
    { name: 'UI draws', until: (r) => (r.snapshot?.stage ?? 0) >= 6 }, digest('UI'),
    { name: 'restart', send: { do: 'restart' }, until: (r) => (r.snapshot?.stage ?? 9) < 4 },
    { name: 'UI draws again', until: (r) => (r.snapshot?.stage ?? 0) >= 6 }, digest('UI again'), pause(5), digest('later'),
  ];
  const finger = (down: boolean): Step => ({ name: '', send: { do: 'touch', x: 40, y: 176, down }, until: () => true });
  const held: Step[] = [
    { name: 'UI draws', until: (r) => (r.snapshot?.stage ?? 0) >= 6 }, finger(true), pause(0.5), digest('held'),
    pause(0.5), finger(true), finger(false), pause(1), digest('lifted'),
  ];
  const steps = goal === 'held' ? held : goal === 'home' ? home : goal === 'restart' ? restart : goal === 'touch' ? [...home, ...touch] : goal === 'print' ? [...home, ...touch, ...print]
    : goal.split(',').flatMap((t): Step[] => [{ name: '', until: (r) => vtime(r) >= Number(t) }, digest(`${t} s`)]);
  steps.splice(steps.findIndex((s) => s.send?.do === 'digest') + 1, 0, ...save);
  let at = 0;
  let sent = false;
  const start = startOf(common.build);
  const ok = await runVm({
    ...common, start, startTime: START, turbo: env.TURBO !== '0',
    onState(gz) { if (stateFile !== undefined) writeState(stateFile, gz, start); },
    onReport(r) {
      parts(r);
      if (r.phase === 'error') { console.log(r.log); return 'stop'; }
      const s = steps[at];
      if (!s) return 'stop';
      if (s.send && !sent) { sent = true; return s.send; }
      if (!s.until(r)) return undefined;
      if (s.name) say(s.name, r);
      if (r.digests.length > digests.length) console.log(`  ${r.digests.at(-1)}, taken in ${r.digestMs.toFixed(0)} ms`);
      digests = r.digests;
      inputs = r.inputs;
      sent = false;
      return ++at === steps.length ? 'stop' : undefined;
    },
  });
  const times = digests.map((d) => d.split(' ')[0] ?? '');
  await Bun.write(file, JSON.stringify({
    startTime: START, start: textOf(start), digests, replay: { inputs, checks: times.slice(0, -1), until: times.at(-1) ?? '0' },
  } satisfies Recording));
  console.log(`${inputs.length} inputs, ${digests.length} digests, load ${loadavg()[0]?.toFixed(0)}${ok ? '' : ', time limit'}`);
  process.exit(ok && at === steps.length ? 0 : 1);
}

const want = await Bun.file(file).json() as Recording;
if (env.CHECKS === '0') {
  want.replay.checks = [];
  want.digests = want.digests.slice(-1);
}
if (stateFile !== undefined) {
  const from = BigInt(want.digests.shift()?.split(' ')[0] ?? 0);
  want.replay.checks = want.replay.checks.filter((t) => BigInt(t) > from);
  want.replay.inputs = want.replay.inputs.filter(([t]) => BigInt(t) > from);
}
let bad = false;
const ok = await runVm({
  ...common, start: parseStart(want.start ?? 'none'), startTime: want.startTime, replay: want.replay, turbo: true, ...(stateFile === undefined ? {} : { state: stateFile }),
  onReport(r) {
    parts(r);
    if (r.phase === 'error' || r.log.includes('[page]')) { console.log(r.log); bad = true; return 'stop'; }
    for (const d of r.digests.slice(digests.length)) {
      const same = d === want.digests[digests.length];
      say(`${d} ${same ? 'EQUAL' : `DIFFERS from ${want.digests[digests.length]}`}`, r);
      digests.push(d);
      if (!same) { bad = true; return 'stop'; }
    }
    return digests.length === want.digests.length ? 'stop' : undefined;
  },
});
const got = JSON.stringify(digests) === JSON.stringify(want.digests);
console.log(!ok ? 'time limit' : got && !bad ? 'the same state' : 'NOT the same state');
process.exit(ok && got && !bad ? 0 : 1);
