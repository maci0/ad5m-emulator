// Test servers of the firmware source picker, at the addresses of ../run.ts: one
// serves the page, the recipes and the base pack; the other stands in for
// FlashForge's server (no CORS header) and the archive.
//
// Cases, as /fw/CASE/VERSION/recipe.json:
//   ok        FlashForge refuses, the archive delivers
//   vendor    FlashForge allows page access
//   silent    FlashForge never answers
//   mismatch  the archive changes one byte
//   slow      the archive stalls after the first chunk
//   down      the archive answers 503
//   local     as ok, with a recipe marked local_only
//   own       the package comes from this computer too, as with tools/local.ts
//   gone      the recipe is not there any more
//   real      packs named by AD5M_LOCAL_RECIPES=5.2.0=DIR:5.1.9=DIR, for
//             a run by hand with &local; they never leave this machine
//
// The emulator of start.html, as /vm/CASE/RUN/FILE, with stand-ins for its
// files. RUN is a word of the test, which counts the requests of its own:
//   silent    the .wasm never answers the first time
//   cut       the .wasm stops in the middle the first time
//   busy      each file answers 503 twice
//   gone      the files are not there any more
//   stands    it begins, reads the first sector of its disk, writes to it, and
//             then nothing in it moves any more: see emulator.js
//
// The package of sticks.html, as /packages/CASE/NAME:
//   ok        it comes
//   broken    the first answer stops in the middle
//   cut       every answer stops in the middle
//   wrong     one byte is changed
//   slow      it stops in the middle and never ends
//   gone      the site does not have it
// SPDX-License-Identifier: GPL-2.0-or-later

import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CACHE_DIR, PICKER, REMOTE } from '../run.ts';
import { basePack, pack, recipe, VERSIONS, type Version } from './fixtures.ts';
import { PACKAGE, packageBytes } from './package.ts';

const packs = Object.fromEntries((Object.keys(VERSIONS) as Version[]).map((v) => [v, pack(v)])) as Record<Version, Buffer>;
const real = new Map((process.env.AD5M_LOCAL_RECIPES ?? '').split(':').filter(Boolean).map((e) => e.split('=') as [string, string]));

function range(req: IncomingMessage, size: number): [number, number] | null {
  const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
  return m && Number(m[1]) < size ? [Number(m[1]), Math.min(Number(m[2]), size - 1)] : null;
}

function sendRange(req: IncomingMessage, res: ServerResponse, data: Buffer): void {
  const r = range(req, data.length);
  if (!r) return void res.writeHead(416).end();
  res.writeHead(206, { 'content-type': 'application/octet-stream' }).end(data.subarray(r[0], r[1] + 1));
}

/** The path below the word of this run, or '' for a request from elsewhere. */
const below = (base: string, req: IncomingMessage) => (req.url?.startsWith(base) ? req.url.slice(base.length - 1) : '');

function remote(req: IncomingMessage, res: ServerResponse): void {
  const [, server, name, version] = /^\/(vendor|archive)\/(\w+)\/([\d.]+)\.tgz$/.exec(below(REMOTE.base, req)) ?? [];
  if (req.method !== 'GET' || !server || !version || !(version in packs)) return void res.writeHead(405).end();
  if (server === 'archive' || name === 'vendor') res.setHeader('access-control-allow-origin', '*');
  if (server === 'vendor' && name === 'silent') return;
  if (server === 'archive' && name === 'down') return void res.writeHead(503).end();
  let data = packs[version as Version];
  if (server === 'archive' && name === 'mismatch') {
    data = Buffer.from(data);
    data[3_500_000]! ^= 1;
  }
  if (server === 'archive' && name === 'slow' && (range(req, data.length)?.[0] ?? 0) > 0) return; // until the client gives up
  sendRange(req, res, data);
}

function local(req: IncomingMessage, res: ServerResponse, next: () => void): void {
  const [, name, version, file] = /^\/fw\/(\w+)\/([\d.]+)\/(recipe\.json|base\.pack)$/.exec(below(PICKER.base, req)) ?? [];
  if (!name || !version || !file) return next();
  if (name === 'gone') return void res.writeHead(404).end();
  if (name === 'real') {
    const path = join(real.get(version) ?? '/nonexistent', file);
    if (!existsSync(path)) return void res.writeHead(404).end();
    const r = range(req, statSync(path).size);
    if (r) createReadStream(path, { start: r[0], end: r[1] }).pipe(res.writeHead(206));
    else createReadStream(path).pipe(res.writeHead(200));
    return;
  }
  if (file === 'base.pack') return sendRange(req, res, basePack);
  const at = (server: string) => `${REMOTE.url}${server}/${name}/${version}.tgz`;
  const body = recipe(version as Version, { vendor: at('vendor'), archive: at('archive'), local: name === 'own' ? at('archive') : undefined }, name === 'local');
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

const EMULATOR = {
  'qemu-system-arm.js': 'export default () => Promise.reject(new Error("stand-in"));',
  // The smallest module, and a section without a meaning to give it a length.
  'qemu-system-arm.wasm': Buffer.concat([Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 0, 0xc0, 0x9a, 0x0c, 1, 120]), Buffer.alloc(199_998)]),
  'eboard_iap_64k.bin': Buffer.alloc(65536),
} as const;
const asked = new Map<string, number>();

function emulator(req: IncomingMessage, res: ServerResponse, next: () => void): void {
  const [path, name, , file] = /^\/vm\/(\w+)\/([\w-]+)\/([\w.-]+)$/.exec(below(PICKER.base, req)) ?? [];
  if (!path || !file || !(file in EMULATOR)) return next();
  const times = (asked.get(path) ?? 0) + 1;
  asked.set(path, times);
  if (name === 'gone') return void res.writeHead(404).end();
  if (name === 'busy' && times < 3) return void res.writeHead(503).end();
  const wasm = file.endsWith('.wasm');
  if (name === 'silent' && wasm && times === 1) return;
  const body = name === 'stands' && file.endsWith('.js') ? readFileSync(new URL('./emulator.js', import.meta.url)) : Buffer.from(EMULATOR[file as keyof typeof EMULATOR]);
  if (req.headers.range) {
    const from = Number(/^bytes=(\d+)-/.exec(req.headers.range)?.[1]);
    return void res.writeHead(206, { 'content-range': `bytes ${from}-${body.length - 1}/${body.length}` }).end(body.subarray(from));
  }
  res.writeHead(200, { 'content-type': wasm ? 'application/wasm' : 'text/javascript', 'content-length': body.length });
  if (name === 'cut' && wasm && times === 1) res.write(body.subarray(0, 100_000));
  else res.end(body);
}

const whole = Buffer.from(packageBytes());

function packages(req: IncomingMessage, res: ServerResponse, next: () => void): void {
  const [, name, file] = /^\/packages\/(\w+)\/([\w.-]+)$/.exec(below(PICKER.base, req)) ?? [];
  if (name === undefined || file !== PACKAGE.name) return next();
  if (name === 'gone') return void res.writeHead(404).end();
  let body = whole;
  if (name === 'wrong') {
    body = Buffer.from(whole);
    body[2_000_000]! ^= 1;
  }
  const from = name === 'cut' ? 0 : Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? '')?.[1] ?? 0);
  if (from > 0) res.writeHead(206, { 'content-range': `bytes ${from}-${body.length - 1}/${body.length}`, 'content-length': body.length - from });
  else res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
  if (from > 0 || name === 'ok' || name === 'wrong') return void res.end(body.subarray(from));
  res.write(body.subarray(0, 1_000_000), () => {
    // The browser has to have got the first part.
    if (name !== 'slow') setTimeout(() => res.destroy(), 100);
  });
}

const isolation = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };

export default {
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: PICKER.base,
  cacheDir: CACHE_DIR,
  server: {
    host: '127.0.0.1', port: PICKER.port, strictPort: true, headers: isolation, hmr: false,
    fs: { allow: [fileURLToPath(new URL('../../..', import.meta.url))] },
  },
  plugins: [{
    name: 'picker-servers',
    configureServer(server: { middlewares: { use(handler: typeof local): void }; httpServer: { on(event: 'close', f: () => void): void } | null }) {
      server.middlewares.use(local);
      server.middlewares.use(emulator);
      server.middlewares.use(packages);
      const other = createServer(remote).listen(REMOTE.port, '127.0.0.1');
      server.httpServer?.on('close', () => other.close());
    },
  }],
};
