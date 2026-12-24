// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { version } from '../package.json' with { type: 'json' };
import { serveRelease } from './serve-release.ts';
import { pinned } from './stage-program.ts';

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'ad5m-stage-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('only a file with the pinned size and SHA-256 passes', () => {
  const data = new TextEncoder().encode('qemu');
  const want = { size: 4, sha256: new Bun.CryptoHasher('sha256').update(data).digest('hex') };
  expect(pinned('q', data, want)).toBe(data);
  expect(() => pinned('q', new TextEncoder().encode('qemv'), want)).toThrow('q is not the file that is pinned');
});

test('a program of another version is not staged', () => {
  const program = join(dir, 'p');
  writeFileSync(program, '#!/bin/sh\necho ad5m-emulator 0.0.1\n', { mode: 0o755 });
  const r = Bun.spawnSync(['bun', join(import.meta.dir, 'stage-program.ts'), join(dir, 'out'), '--program', program, '--public', dir, '--commit', 'a'.repeat(40)]);
  expect(r.stderr.toString()).toBe(`[program] FAIL ${program} is ad5m-emulator 0.0.1, not ${version}\n`);
  expect(r.exitCode).toBe(1);
});

test('the server for the trial leads to the version and gives only files of the directory', async () => {
  writeFileSync(join(dir, 'a'), 'x');
  const server = serveRelease(dir, '1.2.3', 0, () => {});
  try {
    const at = (path: string) => fetch(`http://127.0.0.1:${server.port}${path}`, { redirect: 'manual' });
    expect((await at('/latest')).headers.get('location')).toBe('/releases/tag/v1.2.3');
    expect(await (await at('/download/v1.2.3/a')).text()).toBe('x');
    for (const path of ['/download/v1.2.2/a', '/download/v1.2.3/b', '/a']) expect((await at(path)).status).toBe(404);
  } finally {
    await server.stop(true);
  }
});
