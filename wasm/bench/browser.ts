// Boot the benchmark image in headless Chromium and print the time of each
// console marker, plus the CPU time of the busiest renderer thread, which is
// the vCPU. Wall time depends on the load of the host, CPU time much less.
// Usage: bun wasm/bench/browser.ts BUILD_DIR [extra qemu arguments]
//   CONSOLE=stdio for builds without the shared memory console
//   LIMIT=seconds, JSFLAGS=flags for V8
//   PERF='MARKER,seconds' records the busiest thread with perf from MARKER on
//   into .scratch/bench/perf.data; runs our own page without the sandbox
import { mkdtempSync, rmSync } from 'node:fs';
import { MARKERS, benchArgs, busiestThread, report } from './common.ts';

const root = new URL('../..', import.meta.url).pathname;
const [build = 'build/wasm', ...extra] = process.argv.slice(2);
const perf = process.env.PERF?.split(',');
const limit = Number(process.env.LIMIT ?? 60) * 1000;
const useStdio = process.env.CONSOLE === 'stdio';

const args = benchArgs('/');
if (!useStdio) {
  args.splice(args.indexOf('-serial'), 2, '-chardev', 'wasm,id=con', '-serial', 'chardev:con');
}
args.push(...extra);

let text = '';
const seen = new Map<string, number>();
let finish: (ok: boolean) => void = () => {};
const finished = new Promise<boolean>((r) => { finish = r; });

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/config') return Response.json({ build, args, useStdio });
    if (url.pathname === '/log') {
      const { t, data, done } = await req.json() as { t: number; data: string; done?: string };
      text += data;
      for (const m of MARKERS) {
        if (seen.has(m) || !text.includes(m)) continue;
        seen.set(m, t);
        if (m === perf?.[0]) record(perf[1] ?? '5');
      }
      if (done !== undefined) { text += `\n[page] ${done}\n`; finish(false); }
      if (seen.has('BENCH end')) finish(true);
      return new Response('');
    }
    const path = url.pathname === '/' ? 'wasm/bench/page.html' : url.pathname.slice(1);
    if (path.includes('..')) return new Response('', { status: 400 });
    const file = Bun.file(root + path);
    if (!(await file.exists())) return new Response('', { status: 404 });
    return new Response(file, {
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cache-Control': 'no-store',
      },
    });
  },
});

const profile = mkdtempSync(`${root}.scratch/chrome-`);
const chrome = Bun.spawn([
  process.env.CHROME ?? 'chromium', '--headless=new', '--disable-gpu', '--no-first-run',
  '--disable-extensions', '--disable-background-networking', `--user-data-dir=${profile}`,
  ...(perf ? ['--no-sandbox', '--js-flags=--perf-basic-prof'] : []),
  ...(process.env.JSFLAGS ? [`--js-flags=${process.env.JSFLAGS}`] : []),
  `http://127.0.0.1:${server.port}/`,
], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });

function record(seconds: string): void {
  Bun.spawnSync(['mkdir', '-p', `${root}.scratch/bench`]);
  Bun.spawn(['perf', 'record', '-q', '-F', '999', '-t', busiestThread(chrome.pid).tid,
    '-o', `${root}.scratch/bench/perf.data`, '--', 'sleep', seconds],
  { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' });
}

const timer = setTimeout(() => finish(false), limit);
const ok = await finished;
clearTimeout(timer);
const { cpu } = busiestThread(chrome.pid);
chrome.kill();
await chrome.exited;
rmSync(profile, { recursive: true, force: true });
await server.stop(true);
await Bun.write(`${root}.scratch/bench/${build.replaceAll('/', '-')}.log`, text);
report(build, seen);
console.log(`${build}: vCPU thread ${cpu.toFixed(1)} s CPU`);
if (!ok) console.log(text.slice(-1500));
process.exit(ok ? 0 : 1);
