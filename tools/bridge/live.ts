#!/usr/bin/env bun
// Runs the emulated printer on this computer and shows it in the browser. One
// command starts QEMU, the bridge and a server for the page, and prints the
// address to open. Ctrl-C ends all three.
//
// Usage: bun tools/bridge/live.ts IMAGE --mcus DIR [--area DIR | --flash-boot |
//          --direct | --kernel FILE [--dtb FILE]] [--iap FILE] [--qemu FILE]
//          [--icount OPTIONS] [--emmc hs200] [--timed] [--cpu-speed]
//          [--keep DISK [--seed]] [--usb PATH]... [--net]
//          [--no-add-ons] [--no-forge-x-usb] [--port N] [--site DIR]
//        bun tools/bridge/live.ts --attach TWIN [--console SOCKET] [--port N]
//          [--site DIR]
//
//   IMAGE         raw eMMC image, never written to
//   --mcus DIR    unpacked OTA control package (Mainboard-*.bin, Eboard-*.hex)
//   --area DIR    boot area for the start from power on, from
//                 tools/bootchain/own/build.sh (default: build/bootchain-own)
//   --flash-boot  start from the boot chain that IMAGE holds
//   --direct      start the kernel of IMAGE without boot loader
//   --kernel FILE start this uImage without boot loader; sunxi.dtb beside it
//   --iap FILE    eboard bootloader (default: build/iap/eboard_iap_64k.bin)
//   --icount OPT  QEMU's -icount (default: shift=0,sleep=on,align=on);
//                 shift=1 for a slower host, see docs/running.md
//   --emmc hs200  the eMMC offers HS200, if the machine is made now; needs the
//                 QEMU of v1.1.0
//   --timed       transfers of the eMMC take time and the processor gets warm,
//                 if the machine is made now; needs the QEMU of v1.2.0
//   --cpu-speed   single-core Cortex-A7 speed matches the printer, if the
//                 machine is made now; needs the QEMU of v1.3.0
//   --keep DISK   raw disk used instead of IMAGE, with all changes kept for
//                 the next start; made from IMAGE if it is missing
//                 (default: changes are discarded)
//   --seed        give DISK random numbers of its own when it is made
//   --usb PATH    USB stick in the port at power on: files or folders, or one
//                 raw .img; what the printer writes to it is discarded
//   --net         network of the printer, without a way out: this computer
//                 reaches the pages, Moonraker and SSH of Forge-X
//   --no-add-ons  the base system of IMAGE is too old for Forge-X, which the
//                 page then says; tools/local.ts knows it from the recipe
//   --no-forge-x-usb  Forge-X cannot read a USB stick on the base system of
//                 IMAGE, which the page then says; also from the recipe
//   --attach TWIN show a machine that already runs, e.g. run-native.sh --twin
//   --port N      port of the page (default: a free one)
//   --site DIR    a built page (default: build it from web)
//
// Page and bridge listen on 127.0.0.1 only. The token after the # in the
// address allows control of the machine: do not pass the address on.
// SPDX-License-Identifier: GPL-2.0-or-later

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { HS200, END_SIGNALS, hasTwinHeader, type Machine, startMachine, staysWithoutTerminal } from './machine.ts';
import { announce, pickPorts } from './net.ts';
import { whyNothingStarts } from './stick.ts';
import { SYSTEM, tied } from './system.ts';
import { alive } from './twin-place.ts';

const ROOT = resolve(import.meta.dir, '../..');
const BUILD_MS = 300_000;
/** After the end of a child: Ctrl-C reaches it too, and a busy computer can tell of its end first. QEMU's last words come in this time as well. */
const SIGNAL_MS = 500;
/** The page gives up a request that is silent for 15 s. */
const NOT_YET_MS = 5000;
const HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  // No other site can load the files, and see by that who runs this.
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

/**
 * Builds the page of this checkout into a new directory in `parent`, so that
 * page and bridge fit together and two starts do not disturb each other. The
 * caller deletes it. `config` is another Vite configuration than that of web.
 */
export function buildSite(parent: string, config?: string): string {
  const web = join(ROOT, 'web');
  if (!existsSync(join(web, 'node_modules'))) throw new Error('The page needs its packages once: bun install --frozen-lockfile --cwd web');
  mkdirSync(parent, { recursive: true });
  clearDead(parent, 'site');
  const out = mkdtempSync(join(resolve(parent), `site-${process.pid}-`));
  // Vite refuses a second build beside the first; ours write to directories of their own.
  const r = Bun.spawnSync([process.execPath, 'x', 'vite', 'build', '--bypass-lock', '--outDir', out, '--emptyOutDir', '--logLevel', 'error', ...(config ? ['--config', config] : [])],
    { cwd: web, timeout: BUILD_MS, stdout: 'ignore', stderr: 'pipe' });
  if (!r.success) {
    rmSync(out, { recursive: true, force: true });
    throw new Error(`Building the page failed: ${r.stderr.toString().trim() || (r.exitedDueToTimeout ? `it took more than ${BUILD_MS / 1000} s` : r.signalCode ?? `exit code ${r.exitCode}`)}`);
  }
  return out;
}

/** Of the page. A browser leaves out port 80. */
const originsOf = (port: number): string[] => ['127.0.0.1', 'localhost'].map((host) => new URL(`http://${host}:${port}`).origin);

/**
 * Serves the files of `site`, and only to a browser that asked for this host.
 * They are read once: the directory is not needed any more.
 * `more` are files from elsewhere by their path; they answer range requests,
 * except those that still come and are passed on as a stream. One that has
 * nothing to send after `notYetMs` is answered with 503 and Retry-After, for
 * which the page (web/src/fetch-bytes.ts) asks again for as long as it takes.
 */
export function servePage(site: string, port: number, more: ReadonlyMap<string, Blob | (() => Promise<Blob | ReadableStream<Uint8Array>>)> = new Map(), notYetMs = NOT_YET_MS) {
  if (!existsSync(join(site, 'index.html'))) throw new Error(`No built page in ${site}`);
  const files = new Map([...new Bun.Glob('**/*').scanSync(site)].map((name) => [name, new Blob([readFileSync(join(site, name))], { type: Bun.file(name).type })]));
  /** Of files whose request was answered before that. The next one hears of it, else the page would ask for ever. */
  const failures = new Map<string, unknown>();
  // All who wait for one download get the same error.
  const told = new WeakSet<Error>();
  const tell = (e: unknown) => {
    if (!(e instanceof Error)) return console.error(String(e));
    if (!told.has(e)) console.error(e.message);
    told.add(e);
  };
  const ready = async (name: string, make: () => Promise<Blob | ReadableStream<Uint8Array>>) => {
    if (failures.has(name)) {
      const e = failures.get(name);
      failures.delete(name);
      throw e;
    }
    const made = make();
    let late = false;
    made.catch((e: unknown) => {
      if (!late) return;
      failures.set(name, e);
      tell(e);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const notYet = new Promise<null>((done) => {
      timer = setTimeout(() => {
        late = true;
        done(null);
      }, notYetMs);
    });
    return Promise.race([made, notYet]).finally(() => clearTimeout(timer));
  };
  return Bun.serve({
    hostname: '127.0.0.1',
    port,
    // A file that is passed on as it comes can stand still. Bun ends a request that is silent for 10 s.
    idleTimeout: 0,
    async fetch(req, server) {
      const { pathname, origin } = new URL(req.url);
      if (!originsOf(server.port!).includes(origin)) return new Response('Forbidden host', { status: 403 });
      const name = pathname.slice(1) || 'index.html';
      const found = more.get(name);
      if (found) {
        let extra: Blob | ReadableStream<Uint8Array> | null;
        try {
          extra = typeof found === 'function' ? await ready(name, found) : found;
        } catch (e) {
          tell(e);
          return new Response('Not available', { status: 502, headers: HEADERS });
        }
        if (extra === null) return new Response('Not here yet', { status: 503, headers: { ...HEADERS, 'Retry-After': '1' } });
        if (extra instanceof ReadableStream) return new Response(extra, { headers: HEADERS });
        const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range') ?? '');
        if (!range) return new Response(extra, { headers: HEADERS });
        const [from, end] = [Number(range[1]), Math.min(Number(range[2]) + 1, extra.size)];
        if (from >= end) return new Response(null, { status: 416, headers: { ...HEADERS, 'Content-Range': `bytes */${extra.size}` } });
        return new Response(extra.slice(from, end), { status: 206, headers: { ...HEADERS, 'Content-Range': `bytes ${from}-${end - 1}/${extra.size}` } });
      }
      const file = files.get(name);
      if (!file) return new Response('Not found', { status: 404 });
      return new Response(file, { headers: HEADERS });
    },
  });
}

/** The program that runs, also after an update has put another one in its place. */
export function ownProgram(path = process.execPath): string {
  const running = `/proc/${process.pid}/exe`;
  if (!existsSync('/proc/self/exe')) return path;
  const [now, mine] = [statSync(path, { throwIfNoEntry: false }), statSync(running)];
  return now?.ino === mine.ino && now.dev === mine.dev ? path : running;
}

async function startBridge(command: readonly string[], twin: string, console: string | undefined, machine: Pick<Machine, 'usbImage' | 'qmp' | 'picture'> | null, pagePort: number) {
  const proc = Bun.spawn(tied([ownProgram(), ...command, '--twin', twin, '--port', '0',
    ...originsOf(pagePort).flatMap((origin) => ['--origin', origin]), ...(console ? ['--console', console] : []), ...(machine ? ['--stick', machine.usbImage, '--qmp', machine.qmp, '--picture', machine.picture, '--waits'] : [])]),
  { stdin: machine ? 'pipe' : 'ignore', stdout: 'pipe', stderr: 'inherit', detached: staysWithoutTerminal });
  let text = '';
  for await (const part of proc.stdout) {
    text += new TextDecoder().decode(part);
    // The token comes this way because arguments are readable by every user.
    const m = /ws:\/\/127\.0\.0\.1:(\d+)\/\?token=([0-9a-f]{32})\n/.exec(text);
    if (m) return { proc, address: `${m[1]}:${m[2]}` };
  }
  throw new Error('The bridge did not start');
}

/** Deletes the directories `KIND-PID-...` of starts that were killed. */
function clearDead(parent: string, kind: 'live' | 'site'): void {
  for (const name of readdirSync(parent)) {
    const [, of, pid] = /^([a-z]+)-(\d+)-/.exec(name) ?? [];
    if (of === kind && !alive(Number(pid))) rmSync(join(parent, name), { recursive: true, force: true });
  }
}

/** The port that `text` names, or null. An empty text is none: 0 would mean any. */
export const portOf = (text: string): number | null => (/^\d{1,5}$/.test(text) && Number(text) <= 65535 ? Number(text) : null);

const USAGE = 'Usage: live.ts IMAGE --mcus DIR [--area DIR | --flash-boot | --direct | --kernel FILE [--dtb FILE]] [--iap FILE] [--qemu FILE] [--icount OPTIONS] [--emmc hs200] [--timed] [--cpu-speed] [--keep DISK [--seed]] [--usb PATH]... [--net] [--no-add-ons] [--no-forge-x-usb] [--port N] [--site DIR]\n       live.ts --attach TWIN [--console SOCKET] [--port N] [--site DIR]';

/** What differs where there is no clone. */
export interface Own {
  /** For the files of a run. */
  scratch?: string | undefined;
  /** Arguments that make this program the bridge. */
  bridge?: readonly string[] | undefined;
  /** Files that the page finds beside it. */
  more?: Parameters<typeof servePage>[2];
}

/** The command line without the program name. Returns the exit code. */
export async function main(argv: string[], { scratch = join(ROOT, '.scratch'), bridge: command = [join(import.meta.dir, 'bridge.ts')], more }: Own = {}): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      mcus: { type: 'string' },
      area: { type: 'string' },
      'flash-boot': { type: 'boolean', default: false },
      direct: { type: 'boolean', default: false },
      kernel: { type: 'string' },
      dtb: { type: 'string' },
      iap: { type: 'string', default: join(ROOT, 'build/iap/eboard_iap_64k.bin') },
      qemu: { type: 'string', default: join(ROOT, 'build/native/qemu-system-arm') },
      icount: { type: 'string', default: 'shift=0,sleep=on,align=on' },
      keep: { type: 'string' },
      seed: { type: 'boolean', default: false },
      emmc: { type: 'string' },
      timed: { type: 'boolean', default: false },
      'cpu-speed': { type: 'boolean', default: false },
      usb: { type: 'string', multiple: true },
      net: { type: 'boolean', default: false },
      'no-add-ons': { type: 'boolean', default: false },
      'no-forge-x-usb': { type: 'boolean', default: false },
      attach: { type: 'string' },
      console: { type: 'string' },
      port: { type: 'string', default: '0' },
      site: { type: 'string' },
    },
  });
  const port = portOf(v.port);
  const starts = [v.area !== undefined, v['flash-boot'], v.direct || v.kernel !== undefined].filter(Boolean).length;
  const wrong = v.attach !== undefined ? positionals.length > 0 || starts > 0 || v.keep !== undefined || v.seed || v.emmc !== undefined || v.timed || v['cpu-speed'] || v.usb !== undefined || v.net || v['no-add-ons'] || v['no-forge-x-usb'] : positionals.length !== 1 || !v.mcus || starts > 1 || v.seed && v.keep === undefined;
  if (wrong || port === null || v.emmc !== undefined && v.emmc !== HS200) {
    console.error(USAGE);
    return 2;
  }

  if (v.attach !== undefined && !hasTwinHeader(v.attach)) throw new Error(`${v.attach} is not the twin file of a machine that runs (run-native.sh --twin FILE)`);

  const signalled = new Promise<'signal'>((done) => {
    for (const name of END_SIGNALS) process.on(name, () => done('signal'));
  });
  const wasStopped = async () => await Promise.race([signalled, Bun.sleep(SIGNAL_MS)]) === 'signal';

  mkdirSync(scratch, { recursive: true });
  clearDead(scratch, 'live');
  const dir = mkdtempSync(join(scratch, `live-${process.pid}-`));
  let machine: Machine | null = null;
  let page: ReturnType<typeof servePage> | null = null;
  let bridge: Awaited<ReturnType<typeof startBridge>> | null = null;
  let ended = false;
  let waits: string | null = null;
  const tellPage = () => {
    const to = ended ? undefined : bridge?.proc.stdin;
    if (!to) return;
    to.write(`${waits ?? ''}\n`);
    void to.flush();
  };
  try {
    if (!v.site) console.log('Building the page');
    const site = v.site ? resolve(v.site) : buildSite(dir);
    // Before the ports of the network are chosen: --port can name one of them.
    page = servePage(site, port, more);
    if (!v.site) rmSync(site, { recursive: true });
    const net = v.net ? await pickPorts() : undefined;
    if (v.attach === undefined) {
      console.log('Starting the machine');
      machine = await startMachine({
        image: positionals[0]!, dir, qemu: v.qemu, mcus: v.mcus, iap: v.iap, icount: v.icount, burstUs: 200, keep: v.keep, seed: v.seed, emmc: v.emmc, timed: v.timed, cpuSpeed: v['cpu-speed'], usb: v.usb, net,
        onWait: (why) => {
          waits = why;
          tellPage();
        },
        boot: v.direct || v.kernel ? { kernel: v.kernel, dtb: v.dtb } : v['flash-boot'] ? 'flash' : { area: v.area ?? join(ROOT, 'build/bootchain-own') },
      });
    }
    bridge = await startBridge(command, machine?.twin ?? resolve(v.attach!), machine?.console ?? v.console, machine, page.port!);
    // It can have begun before there was a bridge.
    if (waits !== null) tellPage();
    await machine?.powerOn();
    if (machine?.stick) {
      console.log(`On the USB stick: ${machine.stick}`);
      const why = whyNothingStarts(v.usb!, { forgeX: !v['no-add-ons'], forgeXReads: !v['no-forge-x-usb'] });
      if (why) console.log(why);
    }
    console.log(`Open http://127.0.0.1:${page.port}/#native=${bridge.address}${v['no-add-ons'] ? '&add-ons=no' : ''}${v['no-forge-x-usb'] ? '&forge-x-usb=no' : ''}\nCtrl-C ends the machine.`);
    if (net) {
      console.log('Network on. The addresses follow when the printer answers.');
      void announce(net, (text) => console.log(text), () => ended);
    }
    const end = await Promise.race([signalled, bridge.proc.exited.then(() => 'bridge' as const), ...(machine ? [machine.qemu.exited.then(() => 'qemu' as const)] : [])]);
    if (end === 'signal') return 0;
    if (end === 'bridge') throw new Error(`The bridge exited with ${bridge.proc.exitCode ?? bridge.proc.signalCode}`);
    if (await wasStopped()) return 0;
    const { exitCode, signalCode } = machine!.qemu;
    const text = machine!.errors();
    console.error(`QEMU ended (${signalCode ?? `exit code ${exitCode}`})${text ? `:\n${text}` : '.'}`);
    return exitCode === 0 ? 0 : 1;
  } catch (e) {
    // Ctrl-C ends the tools of the preparation too: their failure is no news.
    if (await wasStopped()) return 0;
    throw e;
  } finally {
    ended = true;
    // The bridge first: it tells the page that this is the end.
    if (bridge) {
      // A process of Windows has no signal that it could answer. It ends with its input.
      if (SYSTEM === 'windows' && bridge.proc.stdin) void bridge.proc.stdin.end();
      else bridge.proc.kill();
      const late = setTimeout(() => bridge!.proc.kill('SIGKILL'), 3000);
      await bridge.proc.exited;
      clearTimeout(late);
    }
    await machine?.stop();
    await page?.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (e) {
    console.error(`live.ts: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
