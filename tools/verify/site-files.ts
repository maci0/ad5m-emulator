#!/usr/bin/env bun
// File list of the built site, so a check of the deployed copy covers every
// file and not only index.html.
//
//   site-files.ts write DIR       write DIR/site-files.json
//   site-files.ts check DIR       fail unless the list matches DIR exactly
//   site-files.ts fetch URL DIR   download every listed file, compare size and
//                                 SHA-256, and save it below DIR
//
// A web server cannot be asked for files the list does not name. The Pages
// workflow closes that gap with "check" on the directory it uploads.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

export const LIST_NAME = 'site-files.json';
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const FILE_TIMEOUT_MS = 60_000;
const PARALLEL = 4;

export interface SiteFile {
  path: string;
  size: number;
  sha256: string;
}

interface SiteList {
  version: 1;
  files: SiteFile[];
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Files below dir, sorted, without the list itself. */
export function listFiles(dir: string): SiteFile[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => {
      const full = join(e.parentPath, e.name);
      if (!e.isFile()) throw new Error(`not a regular file: ${full}`);
      const data = readFileSync(full);
      return { path: relative(dir, full).replaceAll('\\', '/'), size: data.byteLength, sha256: sha256(data) };
    })
    .filter((f) => f.path !== LIST_NAME)
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** Validate a list from the network. Paths must stay inside the target. */
export function parseList(text: string): SiteFile[] {
  const raw = JSON.parse(text) as Partial<SiteList> | null;
  if (raw?.version !== 1 || !Array.isArray(raw.files) || raw.files.length === 0) {
    throw new Error('file list is empty or has an unknown format');
  }
  const seen = new Set<string>();
  for (const f of raw.files as Partial<SiteFile>[]) {
    const ok = typeof f?.path === 'string' && /^[\w.@+-]+(?:\/[\w.@+-]+)*$/.test(f.path)
      && !f.path.split('/').some((p) => p === '.' || p === '..')
      && Number.isSafeInteger(f.size) && f.size! >= 0 && f.size! <= MAX_FILE_BYTES
      && typeof f.sha256 === 'string' && /^[0-9a-f]{64}$/.test(f.sha256);
    if (!ok) throw new Error(`bad entry in file list: ${JSON.stringify(f)}`);
    if (seen.has(f.path!)) throw new Error(`duplicate entry in file list: ${f.path}`);
    seen.add(f.path!);
  }
  if (!seen.has('index.html')) throw new Error('file list has no index.html');
  return raw.files;
}

export function checkDir(dir: string): string[] {
  const listed = new Map(parseList(readFileSync(join(dir, LIST_NAME), 'utf8')).map((f) => [f.path, f]));
  const problems: string[] = [];
  for (const f of listFiles(dir)) {
    const want = listed.get(f.path);
    if (!want) problems.push(`${f.path}: not in the file list`);
    else if (want.sha256 !== f.sha256 || want.size !== f.size) problems.push(`${f.path}: differs from the file list`);
    listed.delete(f.path);
  }
  for (const path of listed.keys()) problems.push(`${path}: listed but missing`);
  return problems;
}

async function get(url: URL): Promise<Uint8Array> {
  let res: Response;
  for (let attempt = 1; ; attempt++) {
    res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(FILE_TIMEOUT_MS) });
    // A server error says nothing about the file; the page tries three times too.
    if (res.status < 500 || attempt === 3) break;
    await Bun.sleep(500 * attempt);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Download the site into dir. Returns the problems found and the file count. */
export async function fetchSite(site: string, dir: string): Promise<{ count: number; bytes: number; problems: string[] }> {
  const base = new URL(site.endsWith('/') || site.endsWith('.html') ? site : `${site}/`);
  const listBytes = await get(new URL(LIST_NAME, base));
  const files = parseList(new TextDecoder().decode(listBytes));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, LIST_NAME), listBytes);
  const problems: string[] = [];
  let bytes = 0;
  const queue = [...files];
  const worker = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      try {
        const data = await get(new URL(f.path, base));
        // Saved before the comparison, so the scan also sees altered files.
        mkdirSync(dirname(join(dir, f.path)), { recursive: true });
        writeFileSync(join(dir, f.path), data);
        bytes += data.byteLength;
        if (data.byteLength !== f.size) problems.push(`${f.path}: ${data.byteLength} bytes, expected ${f.size}`);
        else if (sha256(data) !== f.sha256) problems.push(`${f.path}: SHA-256 differs`);
      } catch (err) {
        problems.push(`${f.path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return { count: files.length, bytes, problems: problems.sort() };
}

if (import.meta.main) {
  const [cmd, a, b] = process.argv.slice(2);
  try {
    let problems: string[] = [];
    let summary = '';
    if (cmd === 'write' && a) {
      const files = listFiles(a);
      const list: SiteList = { version: 1, files };
      writeFileSync(join(a, LIST_NAME), JSON.stringify(list, null, 1) + '\n');
      parseList(readFileSync(join(a, LIST_NAME), 'utf8'));
      summary = `listed ${files.length} files`;
    } else if (cmd === 'check' && a) {
      problems = checkDir(a);
      summary = `${a} matches its file list`;
    } else if (cmd === 'fetch' && a && b) {
      const r = await fetchSite(a, b);
      problems = r.problems;
      summary = `${r.count} files, ${r.bytes} bytes match`;
    } else {
      console.error('Usage: site-files.ts write DIR | check DIR | fetch URL DIR');
      process.exit(2);
    }
    for (const p of problems) console.error(`[site-files] FAIL ${p}`);
    if (problems.length > 0) process.exit(1);
    console.log(`[site-files] ${summary}`);
  } catch (err) {
    console.error(`[site-files] FAIL ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
