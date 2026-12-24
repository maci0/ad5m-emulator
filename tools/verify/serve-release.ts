#!/usr/bin/env bun
// Answers like GitHub for one release that is not published, for the trial of
// ad5m-emulator and scripts/install.sh with its final files (docs/base-pack.md).
//
// Usage: bun tools/verify/serve-release.ts DIR VERSION [PORT]
//
// Prints each request. Then: AD5M_RELEASES=http://127.0.0.1:PORT ad5m-emulator
// SPDX-License-Identifier: GPL-2.0-or-later

import { basename, join } from 'node:path';

export function serveRelease(dir: string, version: string, port: number, tell: (text: string) => void = console.log): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: '127.0.0.1', port,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      tell(pathname);
      if (pathname === '/latest') return new Response(null, { status: 302, headers: { Location: `/releases/tag/v${version}` } });
      if (pathname === `/releases/tag/v${version}`) return new Response('');
      const file = Bun.file(join(dir, basename(pathname)));
      return pathname.startsWith(`/download/v${version}/`) && await file.exists() ? new Response(file) : new Response('Not found', { status: 404 });
    },
  });
}

if (import.meta.main) {
  const [dir, version, port = '18765'] = process.argv.slice(2);
  if (dir === undefined || version === undefined || !/^\d+$/.test(port)) {
    console.error('Usage: serve-release.ts DIR VERSION [PORT]');
    process.exit(2);
  }
  console.log(`http://127.0.0.1:${serveRelease(dir, version, Number(port)).port}`);
}
