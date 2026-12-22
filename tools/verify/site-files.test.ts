// The G8 row of gates.sh against a local server: a clean site, a leak outside
// index.html, and files that are altered, missing or not listed.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkDir, LIST_NAME, listFiles, parseList } from './site-files.ts';

const ROOT = resolve(import.meta.dir, '../..');
// Split so this file does not contain the marker the scanner looks for.
const LEAK = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

function makeSite(chunk = 'export const x = 1;'): string {
  const dir = mkdtempSync(join(tmpdir(), 'ad5m-site-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>t</title>');
  writeFileSync(join(dir, 'assets/chunk.js'), chunk);
  writeList(dir);
  return dir;
}

function writeList(dir: string): void {
  writeFileSync(join(dir, LIST_NAME), JSON.stringify({ version: 1, files: listFiles(dir) }));
}

/** `busy`: how many requests for assets/chunk.js answer HTTP 503 first. */
async function g8(dir: string, busy = 0): Promise<{ row: string; log: string; exit: number }> {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname.slice(1);
      if (path === 'assets/chunk.js' && busy-- > 0) return new Response('busy', { status: 503 });
      const file = Bun.file(join(dir, path));
      return (await file.exists()) ? new Response(file) : new Response('no', { status: 404 });
    },
  });
  cleanup.push(() => void server.stop(true));
  const proc = Bun.spawn(['bash', join(ROOT, 'tools/verify/gates.sh')], {
    env: { ...process.env, AD5M_SITE_URL: `http://127.0.0.1:${server.port}/` },
    stdout: 'pipe', stderr: 'pipe', timeout: 30_000,
  });
  const [out, log, exit] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  return { row: out.split('\n').find((l) => l.startsWith('G8')) ?? '', log, exit };
}

describe('gate G8', () => {
  test('passes on a clean site and counts its files', async () => {
    const r = await g8(makeSite());
    expect(r.row).toMatch(/^G8\s+\| PASS .*2 files/);
  }, 40_000);

  test('asks again after a server error, three times at most', async () => {
    const [passing, lasting] = await Promise.all([g8(makeSite(), 2), g8(makeSite(), 3)]);
    expect(passing.row).toMatch(/^G8\s+\| PASS .*2 files/);
    expect(lasting.row).toMatch(/^G8\s+\| FAIL/);
    expect(lasting.log).toContain('assets/chunk.js: HTTP 503');
  }, 40_000);

  test('fails on a leak in a file other than index.html', async () => {
    const r = await g8(makeSite(`const k = "${LEAK}";`));
    expect(r.row).toMatch(/^G8\s+\| FAIL/);
    expect(r.log).toContain('assets/chunk.js');
    expect(r.exit).toBe(1);
  }, 40_000);

  test('fails when a listed file differs', async () => {
    const dir = makeSite();
    writeFileSync(join(dir, 'assets/chunk.js'), 'export const x = 2;');
    const r = await g8(dir);
    expect(r.row).toMatch(/^G8\s+\| FAIL/);
    expect(r.log).toContain('assets/chunk.js: SHA-256 differs');
  }, 40_000);

  test('fails when a listed file is missing', async () => {
    const dir = makeSite();
    rmSync(join(dir, 'assets/chunk.js'));
    const r = await g8(dir);
    expect(r.row).toMatch(/^G8\s+\| FAIL/);
    expect(r.log).toContain('assets/chunk.js: HTTP 404');
  }, 40_000);

  test('fails when the site has no file list', async () => {
    const dir = makeSite();
    rmSync(join(dir, LIST_NAME));
    expect((await g8(dir)).row).toMatch(/^G8\s+\| FAIL/);
  }, 40_000);
});

describe('file list', () => {
  test('check reports a file that is not listed', () => {
    const dir = makeSite();
    expect(checkDir(dir)).toEqual([]);
    writeFileSync(join(dir, 'extra.bin'), 'x');
    expect(checkDir(dir)).toEqual(['extra.bin: not in the file list']);
  });

  test.each(['../x', '/etc/x', 'a/../x', 'a//x', 'http://h/x', 'a?b'])('rejects path %s', (path) => {
    const files = [{ path: 'index.html', size: 0, sha256: '0'.repeat(64) }, { path, size: 0, sha256: '0'.repeat(64) }];
    expect(() => parseList(JSON.stringify({ version: 1, files }))).toThrow('bad entry');
  });
});
