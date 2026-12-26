// Runs one VM behind WasmBackend in headless Chromium. The page's sources are
// served as they are, with types stripped per file.
// SPDX-License-Identifier: GPL-2.0-or-later
import { globSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { checkState, type StartOptions, startOf } from './start-options';

/** An input as JSON: time in ns, op, words. */
export type WireInput = [string, number, ...number[]];
export interface WireReplay { inputs: WireInput[]; until: string; checks: string[] }

export interface TestConfig {
  /** Milliseconds since 1970 for the printer's clock, or null for now. */
  startTime: number | null;
  replay: WireReplay | null;
  /** Log the digest of each part of the machine. */
  parts: boolean;
  moduleUrl: string;
  args: string[];
  /** Paths in the module's file system. */
  files: string[];
  /** Size of the disk image in bytes, 0 for none. */
  disk: number;
  turbo: boolean;
  /** Boot the printer from the disk alone, with these options. `args` are added. */
  printer: ({ icount: string } & StartOptions) | null;
  /** Keep the changes of the disk in the browser under this name. */
  stored: string | null;
  /** With `replay`: the name of the file on the stick that RunOptions.stick plugs in during the replay. */
  plugged: string | null;
  /** Keep the raw deposition records for the command `deposits`. */
  deposits: boolean;
  /** Start from the state at /state. */
  resume: boolean;
}
export interface Report {
  t: number;
  /** The arguments of QEMU at power on. They are in the first `log` too. */
  args: readonly string[];
  console: string;
  log: string;
  phase: string;
  diskBytes: number;
  events: { deposition: number; uart: number; mmio: number };
  /** Deposition records that the page was too late for. */
  dropped: number;
  clocks: { vtimeS: number; rtimeS: number; instructions: number } | null;
  snapshot: { stage: number; vtime: number; ratio: number; fbSeq: number; hotend: number; inputs: number; light: number; filament: number; z: number } | null;
  regions: number;
  /** Compressed size of the state saved by this page, -1 if that failed. */
  stored: number;
  resumed: boolean;
  /** Bytes the browser holds of the changed disk, and whether it has no room for more. */
  diskStored: number;
  full: boolean;
  /** Milliseconds from console input to its echo, one per `ping`. */
  echoes: number[];
  /** Longest time between two values of virtual time since the last report, ms. */
  stillMs: number;
  stopped: boolean;
  /** "TIME SHA-256" per digest command or check of a replay. */
  digests: string[];
  digestMs: number;
  inputs: WireInput[];
  /** Version of Forge-X on the kept disk at the last start, null without it or if it is not known. */
  forgeX: string | null;
  /** Outcome of the last plug or unplug, empty before it. */
  usb: string;
}
export type Command =
  | { do: 'digest' }
  /** Power off and on. */
  | { do: 'restart' }
  /** After `full`. */
  | { do: 'retry' }
  /** End the page after so many ms, send its stored disk to onExport and resume the saved machine, or start anew. */
  | { do: 'export'; after: number; fresh: boolean }
  /** Send the deposition records to onExport. */
  | { do: 'deposits' }
  /** Send the profile of a build with -fprofile-generate to onExport as `profraw`. */
  | { do: 'profraw' }
  | { do: 'pause' } | { do: 'resume' } | { do: 'shot' } | { do: 'save'; keep?: boolean; /** Although a stick is in: the page refuses that. */ stick?: boolean } | { do: 'reload'; broken?: boolean }
  /** Send an empty line and time the answer. */
  | { do: 'ping' }
  | { do: 'stop' }
  /** A USB stick with one file, `name`, of `size` bytes: byte i is i * 31 >> 8. */
  | { do: 'plug'; name: string; size: number }
  /**
   * The same on a stick of `bytes`. With `keep` the page stores what the guest writes, and `unplug`
   * sends the image as it was plugged, `data` and `index` to onExport before it reports the outcome.
   */
  | { do: 'plug'; name: string; size: number; bytes: number; keep: boolean }
  /** One with the file of RunOptions.stick. */
  | { do: 'plug'; name: string }
  | { do: 'unplug' }
  | { do: 'turbo'; on: boolean }
  | { do: 'type'; text: string } | { do: 'touch'; x: number; y: number; down: boolean };

export interface RunOptions {
  build: string;
  args: string[];
  /** Module path to host path. */
  files: Record<string, string>;
  disk?: string;
  turbo?: boolean;
  startTime?: number;
  replay?: WireReplay;
  /** See TestConfig. The only file is the eboard bootloader, if any. */
  printer?: { icount: string };
  /** Of the printer. Default: startOf(build), those of a visitor's new printer. */
  start?: StartOptions;
  stored?: string;
  plugged?: string;
  deposits?: boolean;
  /** Host path of a file for the USB stick. */
  stick?: string;
  onExport?: (name: string, data: Uint8Array) => void;
  limitMs: number;
  /** Called for each report. Return 'stop' to end, or a command to send. */
  onReport: (r: Report) => Command | 'stop' | undefined;
  onShot?: (rgba: Uint8Array) => void;
  onDiskRequest?: () => void;
  /** Compressed state from an earlier run. */
  state?: string;
  /** Gets the state of a 'save' with `keep`. */
  onState?: (gz: Uint8Array, start: StartOptions) => void;
  /** Gets each JPEG the page made for the guest. */
  onPicture?: (jpeg: Uint8Array) => void;
  /** Process ID of the browser. */
  onBrowser?: (pid: number) => void;
}

const root = new URL('../..', import.meta.url).pathname;
/** Headers for shared memory. */
export const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cache-Control': 'no-store',
};
const transpiler = new Bun.Transpiler({ loader: 'ts', target: 'browser' });

async function source(path: string): Promise<Response> {
  if (path.includes('..')) return new Response('', { status: 400 });
  for (const p of [path, `${path}.ts`]) {
    const file = Bun.file(root + p);
    if (!(await file.exists())) continue;
    if (!p.endsWith('.ts')) return new Response(file, { headers: isolation });
    return new Response(transpiler.transformSync(await file.text()),
      { headers: { ...isolation, 'Content-Type': 'text/javascript' } });
  }
  return new Response('', { status: 404 });
}

/** Resolves to true if onReport stopped the run, false at the time limit. */
export async function runVm(o: RunOptions): Promise<boolean> {
  let finish: (ok: boolean) => void = () => {};
  let exported = false;
  const finished = new Promise<boolean>((r) => { finish = r; });
  const disk = o.disk ? Bun.file(o.disk) : null;
  const start = o.printer ? o.start ?? startOf(o.build) : {};
  if (o.printer && o.state !== undefined) checkState(o.state, start);
  const config: TestConfig = {
    moduleUrl: `/${o.build}/qemu-system-arm.js`, args: o.args,
    files: Object.keys(o.files), disk: disk?.size ?? 0, turbo: o.turbo ?? false,
    startTime: o.startTime ?? null, parts: Boolean(process.env.PARTS), replay: o.replay ?? null,
    printer: o.printer ? { ...o.printer, ...start } : null, resume: o.state !== undefined, stored: o.stored ?? null,
    plugged: o.plugged ?? null, deposits: o.deposits ?? false,
  };
  const server = Bun.serve({
    port: 0,
    // A disk with Forge-X has about 1 GB of changes.
    maxRequestBodySize: 2 ** 31,
    hostname: '127.0.0.1',
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === '/config') return Response.json(exported ? { ...config, replay: null } : config);
      if (pathname === '/report') {
        const r = o.onReport(await req.json() as Report);
        if (r === 'stop') finish(true);
        return Response.json(r === 'stop' ? {} : r ?? {});
      }
      if (pathname === '/shot') {
        o.onShot?.(new Uint8Array(await req.arrayBuffer()));
        return new Response('');
      }
      if (pathname === '/state') {
        if (req.method === 'GET') return new Response(o.state ? Bun.file(o.state) : '');
        o.onState?.(new Uint8Array(await req.arrayBuffer()), start);
        return new Response('');
      }
      if (pathname === '/stick' && o.stick) return new Response(Bun.file(o.stick));
      if (pathname.startsWith('/export/')) {
        if (pathname === '/export/data' || pathname === '/export/index') exported = true;
        o.onExport?.(pathname.slice(8), new Uint8Array(await req.arrayBuffer()));
        return new Response('');
      }
      if (pathname === '/picture') {
        o.onPicture?.(new Uint8Array(await req.arrayBuffer()));
        return new Response('');
      }
      if (pathname.startsWith('/file/')) {
        const host = o.files[pathname.slice(5)];
        return host ? new Response(Bun.file(host)) : new Response('', { status: 404 });
      }
      if (pathname === '/disk' && disk) {
        o.onDiskRequest?.();
        const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range') ?? '');
        if (!m) return new Response('', { status: 416 });
        return new Response(disk.slice(Number(m[1]), Number(m[2]) + 1), { status: 206 });
      }
      return source(pathname === '/' ? 'wasm/test/page.html' : pathname.slice(1));
    },
  });
  const end = await openBrowser(`http://127.0.0.1:${server.port}/`, (pid) => o.onBrowser?.(pid));
  const timer = setTimeout(() => finish(false), o.limitMs);
  try {
    return await finished;
  } finally {
    clearTimeout(timer);
    await end();
    await server.stop(true);
  }
}

/** Opens `url` in headless Chromium, or in BROWSER=firefox or webkit. Returns how to end it. */
export async function openBrowser(url: string, onPid: (pid: number) => void): Promise<() => Promise<void>> {
  mkdirSync(`${root}.scratch`, { recursive: true });
  const other = process.env.BROWSER;
  return other ? otherBrowser(other, url, onPid) : chromium(url, onPid);
}

/** CHROME, else that of the system, else Playwright's from tests/e2e. */
const chromePath = (): string => process.env.CHROME ?? Bun.which('chromium')
  ?? globSync(`${root}tests/e2e/node_modules/playwright-core/.local-browsers/chromium-*/chrome-linux64/chrome`)[0] ?? 'chromium';

function chromium(url: string, onPid: (pid: number) => void): () => Promise<void> {
  const profile = mkdtempSync(`${root}.scratch/chrome-`);
  const chrome = Bun.spawn([
    chromePath(), '--headless=new', '--disable-gpu', '--no-first-run',
    '--disable-extensions', '--disable-background-networking', `--user-data-dir=${profile}`,
    ...(process.env.CHROME_ARGS?.split(' ').filter(Boolean) ?? []),
    url,
  ], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  onPid(chrome.pid);
  // timeout(1) ends this process only, and the browser would go on without it.
  const end = async () => {
    chrome.kill();
    await chrome.exited;
    rmSync(profile, { recursive: true, force: true });
  };
  const stop = () => { void end().finally(() => process.exit(1)); };
  process.once('SIGTERM', stop).once('SIGINT', stop);
  return async () => {
    process.off('SIGTERM', stop).off('SIGINT', stop);
    await end();
  };
}

/**
 * Playwright's builds: Firefox from tests/e2e, WebKit in Playwright's container,
 * because it needs libraries of Ubuntu. See browser.mjs.
 */
async function otherBrowser(name: string, url: string, onPid: (pid: number) => void): Promise<() => Promise<void>> {
  const modules = `${root}tests/e2e/node_modules/`;
  const container = `ad5m-wasm-webkit-${process.pid}`;
  let command: string[];
  if (name === 'firefox') {
    command = ['node', `${root}wasm/test/browser.mjs`, name, url, `${modules}playwright-core`];
  } else if (name === 'webkit') {
    const { version } = await Bun.file(`${modules}playwright-core/package.json`).json() as { version: string };
    command = ['docker', 'run', '--rm', '-i', '--init', '--name', container, '--network', 'host', '--user', 'pwuser',
      '-v', `${modules}:/modules:ro`, '-v', `${root}wasm/test/browser.mjs:/browser.mjs:ro`,
      `mcr.microsoft.com/playwright:v${version}-noble`, 'node', '/browser.mjs', name, url, '/modules/playwright-core'];
  } else throw new Error(`BROWSER=${name}: firefox or webkit`);
  const browser = Bun.spawn(command, {
    stdin: 'pipe', stdout: 'inherit', stderr: 'inherit',
    env: { ...process.env, ...(name === 'firefox' && { PLAYWRIGHT_BROWSERS_PATH: '0' }) },
  });
  onPid(browser.pid);
  if (name === 'webkit') {
    let pid = 0;
    for (let n = 0; n < 40 && !pid; n++) {
      await Bun.sleep(250);
      pid = Number(Bun.spawnSync(['docker', 'inspect', '-f', '{{.State.Pid}}', container]).stdout.toString());
    }
    onPid(pid);
  }
  return async () => {
    await browser.stdin.end();
    const late = setTimeout(() => browser.kill(), 10_000);
    await browser.exited;
    clearTimeout(late);
  };
}

/** Binary PPM of an 800x480 RGBA picture. */
export function ppm(rgba: Uint8Array): Uint8Array {
  const header = new TextEncoder().encode('P6\n800 480\n255\n');
  const out = new Uint8Array(header.length + 800 * 480 * 3);
  out.set(header);
  for (let i = 0; i < 800 * 480; i++) out.set(rgba.subarray(i * 4, i * 4 + 3), header.length + i * 3);
  return out;
}
