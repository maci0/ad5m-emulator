#!/usr/bin/env bun
// Runs the emulated printer on this computer and shows it in the browser. One
// command starts QEMU, the bridge and a server for the page, and prints the
// address to open. Ctrl-C ends all three.
//
// Usage: bun tools/bridge/live.ts IMAGE --mcus DIR [--area DIR | --flash-boot |
//          --direct | --kernel FILE [--dtb FILE]] [--iap FILE] [--qemu FILE]
//          [--icount OPTIONS] [--port N] [--site DIR]
//        bun tools/bridge/live.ts --attach TWIN [--console SOCKET] [--port N]
//          [--site DIR]
//
//   IMAGE         raw eMMC image; changes to it are discarded
//   --mcus DIR    unpacked OTA control package (Mainboard-*.bin, Eboard-*.hex)
//   --area DIR    boot area for the start from power on, from
//                 tools/bootchain/own/build.sh (default: build/bootchain-own)
//   --flash-boot  start from the boot chain that IMAGE holds
//   --direct      start the kernel of IMAGE without boot loader
//   --kernel FILE start this uImage without boot loader; sunxi.dtb beside it
//   --iap FILE    eboard bootloader (default: build/iap/eboard_iap_64k.bin)
//   --icount OPT  QEMU's -icount (default: shift=1,sleep=on,align=on)
//   --attach TWIN show a machine that already runs, e.g. run-native.sh --twin
//   --port N      port of the page (default: a free one)
//   --site DIR    a built page (default: build it into build/live-site)
//
// Page and bridge listen on 127.0.0.1 only. The token after the # in the
// address allows control of the machine: do not pass the address on.
// SPDX-License-Identifier: GPL-2.0-or-later

import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { type Machine, startMachine } from './machine.ts';

const ROOT = resolve(import.meta.dir, '../..');
const HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

/** Builds the page of this checkout, so that page and bridge fit together. */
function buildSite(): string {
  const web = join(ROOT, 'web');
  const out = join(ROOT, 'build/live-site');
  if (!existsSync(join(web, 'node_modules'))) throw new Error('The page needs its packages once: bun install --frozen-lockfile --cwd web');
  const r = Bun.spawnSync(['bun', 'x', 'vite', 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'error'],
    { cwd: web, timeout: 120_000, stdout: 'ignore', stderr: 'pipe' });
  if (!r.success) throw new Error(`Building the page failed: ${r.stderr.toString().trim()}`);
  return out;
}

/** Serves the files of `site`, and only to a browser that asked for this host. */
export function servePage(site: string, port: number) {
  if (!existsSync(join(site, 'index.html'))) throw new Error(`No built page in ${site}`);
  const files = new Set(new Bun.Glob('**/*').scanSync(site));
  return Bun.serve({
    hostname: '127.0.0.1',
    port,
    fetch(req, server) {
      const { pathname, host } = new URL(req.url);
      if (host !== `127.0.0.1:${server.port}` && host !== `localhost:${server.port}`) return new Response('Forbidden host', { status: 403 });
      const name = pathname.slice(1) || 'index.html';
      if (!files.has(name)) return new Response('Not found', { status: 404 });
      return new Response(Bun.file(join(site, name)), { headers: HEADERS });
    },
  });
}

async function startBridge(twin: string, console: string | undefined, pagePort: number) {
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'bridge.ts'), '--twin', twin, '--port', '0',
    '--origin', `http://127.0.0.1:${pagePort}`, '--origin', `http://localhost:${pagePort}`, ...(console ? ['--console', console] : [])],
  { stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' });
  let text = '';
  for await (const part of proc.stdout) {
    text += new TextDecoder().decode(part);
    // The token comes this way because arguments are readable by every user.
    const m = /ws:\/\/127\.0\.0\.1:(\d+)\/\?token=([0-9a-f]{32})\n/.exec(text);
    if (m) return { proc, address: `${m[1]}:${m[2]}` };
  }
  throw new Error('The bridge did not start');
}

const USAGE = 'Usage: live.ts IMAGE --mcus DIR [--area DIR | --flash-boot | --direct | --kernel FILE [--dtb FILE]] [--iap FILE] [--qemu FILE] [--icount OPTIONS] [--port N] [--site DIR]\n       live.ts --attach TWIN [--console SOCKET] [--port N] [--site DIR]';

async function main(argv: string[]): Promise<number> {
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
      icount: { type: 'string', default: 'shift=1,sleep=on,align=on' },
      attach: { type: 'string' },
      console: { type: 'string' },
      port: { type: 'string', default: '0' },
      site: { type: 'string' },
    },
  });
  const port = Number(v.port);
  const starts = [v.area !== undefined, v['flash-boot'], v.direct || v.kernel !== undefined].filter(Boolean).length;
  const wrong = v.attach !== undefined ? positionals.length > 0 || starts > 0 : positionals.length !== 1 || !v.mcus || starts > 1;
  if (wrong || !Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(USAGE);
    return 2;
  }

  let stopSignal: () => void = () => {};
  const signalled = new Promise<'signal'>((done) => (stopSignal = () => done('signal')));
  process.on('SIGINT', stopSignal);
  process.on('SIGTERM', stopSignal);

  const site = v.site ? resolve(v.site) : buildSite();
  mkdirSync(join(ROOT, '.scratch'), { recursive: true });
  const dir = mkdtempSync(join(ROOT, '.scratch/live-'));
  let machine: Machine | null = null;
  let page: ReturnType<typeof servePage> | null = null;
  let bridge: Awaited<ReturnType<typeof startBridge>> | null = null;
  try {
    if (v.attach === undefined) {
      machine = await startMachine({
        image: positionals[0]!, dir, qemu: v.qemu, mcus: v.mcus, iap: v.iap, icount: v.icount,
        boot: v.direct || v.kernel ? { kernel: v.kernel, dtb: v.dtb } : v['flash-boot'] ? 'flash' : { area: v.area ?? join(ROOT, 'build/bootchain-own') },
      });
    }
    page = servePage(site, port);
    bridge = await startBridge(machine?.twin ?? resolve(v.attach!), machine?.console ?? v.console, page.port!);
    await machine?.powerOn();
    console.log(`Open http://127.0.0.1:${page.port}/#native=${bridge.address}\nCtrl-C ends the machine.`);
    const end = await Promise.race([signalled, bridge.proc.exited.then(() => 'bridge' as const), ...(machine ? [machine.qemu.exited.then(() => 'qemu' as const)] : [])]);
    if (end === 'signal') return 0;
    if (end === 'bridge') throw new Error(`The bridge exited with ${bridge.proc.exitCode}`);
    // QEMU's last words can arrive after its exit.
    await Bun.sleep(200);
    const { exitCode, signalCode } = machine!.qemu;
    const text = machine!.errors();
    console.error(`QEMU ended (${signalCode ?? `exit code ${exitCode}`})${text ? `:\n${text}` : '.'}`);
    return exitCode === 0 ? 0 : 1;
  } finally {
    // The bridge first: it tells the page that this is the end.
    if (bridge) {
      bridge.proc.kill();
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
