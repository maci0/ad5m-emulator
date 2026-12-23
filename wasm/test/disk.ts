// The disk that lasts in the browser: the page is ended at random moments
// while the guest writes, and what the browser holds then is checked on the
// host. Usage: bun wasm/test/disk.ts DISK [ENDS=10]
//   DISK is a raw eMMC image whose root account has no password.
//   For each end: the journal is replayed, e2fsck finds nothing to repair, and
//   the last number that the guest had written and synced is on the disk.
//   Then the machine that was saved before goes on with its own disk state.
// FRESH=1 starts the printer again after each end instead, so that the guest
// repairs its own disk and the changes add up.
// RESTART=N, with FRESH=1, cuts the printer's power N times before each end,
// while it writes: the page stays, and the printer has to find all it had synced.
// BUILD, LIMIT and BROWSER are as in printer.ts. SEED repeats the moments.
// OUT is the directory for the copies of the partitions.
// SPDX-License-Identifier: GPL-2.0-or-later
import { mkdirSync } from 'node:fs';
import { loadavg } from 'node:os';
import { DEFAULT_ICOUNT } from '../../web/src/vm/ad5m';
import { checker } from './check-disk';
import { type Command, type Report, runVm } from './run';

const [disk, count = '10'] = process.argv.slice(2);
if (!disk) throw new Error('usage: bun wasm/test/disk.ts DISK [ENDS]');
const ends = Number(count);
const env = process.env;
const root = new URL('../..', import.meta.url).pathname;
const out = env.OUT ?? `${root}.scratch/disk`;
mkdirSync(out, { recursive: true });

let seed = Number(env.SEED ?? 1);
const random = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };

const check = checker(disk, out);

const LOAD = 'D=$(sed -n "s,^/dev/[^ ]*p7 \\([^ ]*\\) .*,\\1,p" /proc/mounts | head -1); mkdir -p $D/t /root/t; i=$(cat $D/mark 2>/dev/null || echo 0); while :; do i=$((i+1)); ' +
  'dd if=/dev/urandom of=$D/t/new bs=7k count=$((i%60+1)) 2>/dev/null; mv $D/t/new $D/t/$((i%30)); ' +
  'cp $D/t/$((i%30)) /root/t/$((i%5)); [ $((i%9)) = 0 ] && rm -f $D/t/1*; echo $i > $D/mark.new; mv $D/mark.new $D/mark; sync; echo S""YNCED $i; done\n';

let text = '';
let stage: 'login' | 'shell' | 'save' | 'load' | 'ended' = 'login';
let done = 0;
let exported = 0;
const fresh = env.FRESH === '1';
let synced = 0;
/** Lines SYNCED since the load began, and the last one before a restart. */
let seen = 0;
let before = 0;
let restarts = 0;
let sent = false;
let got: { data?: Uint8Array; index?: Uint8Array } = {};
let failure = '';
/** The printer did not start as it should: the disk is checked, then the test ends. */
let broken = '';
let checking: Promise<void> = Promise.resolve();
let endAt = 0;

const ok = await runVm({
  build: env.BUILD ?? 'build/wasm', args: [], disk, printer: { icount: env.ICOUNT ?? DEFAULT_ICOUNT }, stored: 'test',
  files: { '/eboard-boot.bin': `${root}build/iap/eboard_iap_64k.bin` },
  limitMs: Number(env.LIMIT ?? 600) * 1000, turbo: true,
  onExport(name, bytes) {
    if (name === 'data') got = { data: bytes };
    else got.index = bytes;
    const { data, index } = got;
    if (!data || !index) return;
    exported++;
    const last = synced;
    checking = checking.then(async () => {
      const mark = await check(data, index);
      console.log(`end ${++done}: ${(data.length / 2 ** 20).toFixed(1)} MiB of changes, index ${(index.length / 1024).toFixed(0)} KiB, ` +
        `synced ${last}, on the disk ${mark}: ${mark >= last ? 'whole' : 'LOST'}`);
      if (mark < last) failure = 'an acknowledged write is lost';
    }).catch((e: unknown) => { failure = String(e); });
  },
  onReport(r: Report): Command | 'stop' | undefined {
    if (failure || r.phase === 'error') { console.log(failure || r.log, text.slice(-1500)); return 'stop'; }
    if (env.VERBOSE && r.log) process.stdout.write(r.log);
    text += r.console;
    for (const m of r.console.matchAll(/SYNCED (\d+)/g)) {
      synced = Number(m[1]);
      if (seen++ === 0 && fresh && synced <= before) broken = `after a restart the printer counts from ${synced}, it had synced ${before}`;
    }
    if (!broken && /Kernel panic/.test(text)) broken = 'kernel panic';
    if (broken && stage !== 'ended') {
      console.log(broken, text);
      stage = 'ended';
      return { do: 'export', after: 0, fresh };
    }
    if (broken && got.index) { failure = broken; return 'stop'; }
    if (r.stored < 0) { failure = r.log; return 'stop'; }
    switch (stage) {
      case 'login':
        if (!sent && /login: /.test(text)) { sent = true; text = ''; return { do: 'type', text: 'root\n' }; }
        if (sent && /\n# /.test(text)) { stage = fresh ? 'load' : 'save'; sent = false; }
        return undefined;
      case 'save':
        if (!sent) { sent = true; console.log(`shell after ${(r.t / 1000).toFixed(0)} s, load ${loadavg()[0]?.toFixed(0)}`); return { do: 'save' }; }
        if (r.stored > 0) { stage = 'load'; sent = false; return { do: 'resume' }; }
        return undefined;
      case 'load':
        if (r.phase !== 'running') return undefined;
        if (!sent) { sent = true; before = synced; seen = 0; text = ''; return { do: 'type', text: LOAD }; }
        // It writes, and has begun to sync.
        if (seen < 3) return undefined;
        if (fresh && restarts < Number(env.RESTART ?? 0)) {
          if (random(4) > 0) return undefined;
          restarts++;
          sent = false;
          stage = 'login';
          text = '';
          console.log(`power cut after ${synced}`);
          return { do: 'restart' };
        }
        restarts = 0;
        endAt = random(fresh ? 10_000 : 4000);
        stage = 'ended';
        sent = false;
        return { do: 'export', after: endAt, fresh };
      case 'ended':
        if (!got.index || r.resumed === fresh || r.phase !== 'running') return undefined;
        got = {};
        if (exported >= ends) return 'stop';
        text = '';
        stage = fresh ? 'login' : 'load';
        return undefined;
      default:
        return undefined;
    }
  },
});
await checking;
if (failure) console.log(failure);
console.log(ok && !failure && done === ends ? `${done} ends, no damage` : `FAILED after ${done} ends at ${stage}\n${text.slice(-1000)}`);
process.exit(ok && !failure && done === ends ? 0 : 1);
