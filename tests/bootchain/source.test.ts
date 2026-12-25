// The source archives that may be published. AD5M_BOOT_CACHE/downloads with
// uboot-src.zip and optee-src.tar.gz adds the checks on the real archives.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { make as makeOptee, TOP as OPTEE_TOP } from '../../tools/bootchain/own/optee-source.ts';
import { cut, find, make, ORIGIN, problem, read, REVIEWED, TOP, write, type Files } from '../../tools/bootchain/own/source.ts';

const ROOT = join(import.meta.dir, '../..');
const CACHE = process.env.AD5M_BOOT_CACHE ?? join(homedir(), '.cache/ad5m-emulator/bootchain');
const ORIGINAL = join(CACHE, 'downloads', ORIGIN);
const OPTEE = join(CACHE, 'downloads/optee-src.tar.gz');
const DECOMP = join(CACHE, 'ad5m-decomp-ae6640a3bdf45433b723dfb6fa3a4b0652950b20');
const TABLE = '# note\npath\treason\nlib/x/\tdirectory\na.bin\tone file\n';
const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(process.env.AD5M_TMP ?? tmpdir(), 'ad5m-source-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('missing tools are named before a download', () => {
  const tools = join(dir, 'bin');
  mkdirSync(tools);
  for (const name of ['bun', 'bzip2', 'cc', 'curl', 'dtc', 'make', 'patch']) symlinkSync('/bin/true', join(tools, name));
  symlinkSync(Bun.which('dirname')!, join(tools, 'dirname'));
  const made = [join(dir, 'out'), join(dir, 'cache')] as const;
  const run = Bun.spawnSync([Bun.which('bash')!, join(ROOT, 'tools/bootchain/own/build.sh'), made[0]], { env: { PATH: tools, AD5M_BOOT_CACHE: made[1] }, timeout: 60_000 });
  expect([run.exitCode, run.stderr.toString()]).toEqual([1, 'not installed: xxd xz\n']);
  expect(made.some((p) => existsSync(p))).toBe(false);
});

describe('a file that may not be published', () => {
  const REFUSED = [
    '\x7fELF\x01\x01\x01',
    '!<arch>\nx\0',
    'text\0text',
    ' * This program is the proprietary software of\n * Realtek',
    '/* only under the authorized\n * license from Realtek */',
    '// SPDX-License-Identifier: Intel',
    'use in binary form, without\n * modification, are permitted',
    'PROPRIETARY AND CONFIDENTIAL',
    '# may not be\n# distributed',
  ];
  for (const text of REFUSED) test(JSON.stringify(text), () => expect(problem(Buffer.from(text, 'latin1'))).not.toBeNull());
  const ALLOWED = ['/* SPDX-License-Identifier: GPL-2.0+ */\n\tint a;\f\x1b', 'Redistribution and use in source and binary forms, with or without modification, are permitted', '/* \xb0\xe6 */'];
  for (const text of ALLOWED) test(`not ${JSON.stringify(text)}`, () => expect(problem(Buffer.from(text, 'latin1'))).toBeNull());
});

/** A zip whose entries are stored, as `zip` on Unix writes it. */
function zip(entries: readonly [name: string, mode: number, content: string][]): Buffer {
  const [locals, list]: [Buffer[], Buffer[]] = [[], []];
  let at = 0;
  for (const [name, mode, content] of entries) {
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(Bun.hash.crc32(content), 14);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    local.copy(entry, 16, 14, 28);
    entry.writeUInt16LE(mode, 40);
    entry.writeUInt32LE(at, 42);
    locals.push(local, Buffer.from(name + content));
    list.push(entry, Buffer.from(name));
    at += 30 + name.length + content.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...locals, ...list, end]);
}

describe('an archive', () => {
  const ENTRIES: [string, number, string][] = [
    ...['lib/x/1.c', 'lib/xy.c', 'a.bin'].map((n): [string, number, string] => [`top/${n}`, 0o100664, n]),
    ['top/run.sh', 0o100755, 'run.sh'],
    ['top/link', 0o120777, 'run.sh'],
  ];
  const input = (): Files => {
    const path = join(dir, 'in.zip');
    writeFileSync(path, zip(ENTRIES));
    return read(path);
  };

  test('is cut and written, twice with the same bytes', () => {
    const [out, again] = [join(dir, 'a.tar.bz2'), join(dir, 'b.tar.bz2')];
    for (const path of [out, again]) write(cut(input(), TABLE), path);
    expect(readFileSync(out).equals(readFileSync(again))).toBe(true);
    const back = read(out);
    expect(new Set(back.keys())).toEqual(new Set(['lib/xy.c', 'run.sh', 'link', 'REMOVED.tsv']));
    expect(back.get('run.sh')).toEqual({ mode: 0o755, data: Buffer.from('run.sh') });
    expect(back.get('link')).toEqual({ mode: 'link', data: Buffer.from('run.sh') });
    const removed = back.get('REMOVED.tsv')!.data.toString().trimEnd().split('\n').slice(2);
    expect(removed.map((r) => r.split('\t')[0])).toEqual(['lib/x/1.c', 'a.bin']);
    expect(removed[1]).toContain(sha256('a.bin'));
  });

  test('without a file of the table is refused', () => {
    expect(() => cut(input(), `${TABLE}gone.c\tx\n`)).toThrow('gone.c: not in the archive');
  });

  test('with a damaged file is refused', () => {
    const data = zip(ENTRIES);
    data.write('X', data.indexOf('a.bina.bin') + 5);
    writeFileSync(join(dir, 'bad.zip'), data);
    expect(() => read(join(dir, 'bad.zip'))).toThrow('top/a.bin is damaged');
  });

  test('other than the original is refused', () => {
    writeFileSync(join(dir, 'x.zip'), 'x');
    expect(() => make(join(dir, 'x.zip'), join(dir, 'none'))).toThrow('is not uboot-src.zip');
    expect(existsSync(join(dir, 'none'))).toBe(false);
  });
});

test.skipIf(!existsSync(ORIGINAL))('the real archive of U-Boot', () => {
  const files = read(ORIGINAL);
  const found = find(files);
  // Control: the search finds what is known to be there.
  for (const name of ['drivers/video/sunxi/disp2/hdmi/libhdmi_sun8iw11', 'drivers/net/rtl8363_nb/acl.c', 'drivers/usb/host/xhci-rcar-r8a779x_usb3_v3.h', 'tools/binman/test/bss_data']) {
    expect(found.has(name)).toBe(true);
  }
  const out = join(dir, 'uboot.tar.bz2');
  make(ORIGINAL, out);
  const row = readFileSync(join(ROOT, 'tools/bootchain/sources.tsv'), 'utf8').split('\n').find((r) => r.includes(`\t${TOP}.tar.bz2\t`))!;
  expect(sha256(readFileSync(out))).toBe(row.split('\t')[0]!);
  const names = [...read(out).keys()];
  expect(names.filter((n) => !files.has(n))).toEqual(['REMOVED.tsv']);
  expect(names.filter((n) => found.has(n) && !REVIEWED.has(n))).toEqual([]);
}, 60_000);

test.skipIf(!existsSync(OPTEE) || !existsSync(DECOMP))('the licence page names the archive that optee-source.ts makes', () => {
  const sources = JSON.parse(readFileSync(join(ROOT, 'tools/image/licence-sources.json'), 'utf8')) as { boot: { optee: { source: { file: string; sha256: string } } } };
  const listed = sources.boot.optee.source;
  expect(listed.file).toBe(`${OPTEE_TOP}.tar.bz2`);
  const out = join(dir, listed.file);
  makeOptee(OPTEE, DECOMP, out);
  expect(sha256(readFileSync(out))).toBe(listed.sha256);
  const names = read(out);
  expect(names.has('optee_os/LICENSE')).toBe(true);
  expect(names.has('ad5m-decomp/vendor/optee/standby-src/runtime/COPYING')).toBe(true);
}, 60_000);
