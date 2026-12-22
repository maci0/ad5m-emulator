#!/usr/bin/env bun
// Writes the disk that the page would show to the machine, read with the
// page's own code (web/src/disk): the base pack by range requests from a local
// server, the package from a file, every chunk checked.
//
//   assemble.ts RECIPE_DIR OTA OUT.img
//
// OUT.img is sparse and holds vendor bytes, so keep it in .scratch.
// SPDX-License-Identifier: GPL-2.0-or-later

import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { openPickedDisk } from '../../web/src/disk/recipe-disk.ts';
import type { DiskRecipe } from '../../web/src/disk/resolver.ts';

const STEP = 1024 * 1024;

const [dir, ota, out] = process.argv.slice(2);
if (!dir || !ota || !out) {
  console.error('usage: assemble.ts RECIPE_DIR OTA OUT.img');
  process.exit(2);
}
const recipe = await Bun.file(join(dir, 'recipe.json')).json() as DiskRecipe;
const pack = Bun.file(join(dir, 'base.pack'));
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') ?? '');
    if (!range) return new Response(null, { status: 400 });
    return new Response(pack.slice(Number(range[1]), Number(range[2]) + 1), { status: 206 });
  },
});
const file = await open(out, 'wx');
try {
  const disk = await openPickedDisk({ kind: 'recipe', recipe, packUrl: server.url.href, ota: Bun.file(ota) });
  let written = 0;
  await file.truncate(disk.size);
  for (const e of recipe.extents) {
    if (e.src === 'zero') continue;
    const end = (e.start + e.count) * recipe.sector_size;
    for (let at = e.start * recipe.sector_size; at < end; at += STEP) {
      const data = await disk.read(at, Math.min(STEP, end - at));
      await file.write(data, 0, data.length, at);
      written += data.length;
    }
  }
  console.log(`${out}: ${disk.size} bytes, ${written} written`);
} finally {
  await file.close();
  await server.stop(true);
}
