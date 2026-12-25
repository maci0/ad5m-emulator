// Builds full-size sparse images from invented inputs and measures them.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { closeSync, cpSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { buildDisk, sha256File } from '../../tools/image/build-disk.ts';
import { dataRanges, pread } from '../../tools/image/fsmap.ts';
import * as geo from '../../tools/image/geometry.ts';
import { BOOT_AREA_MANIFEST, loadManifest, makeRecipe, NotPublishable } from '../../tools/image/make-recipe.ts';
import { fileSources, loadRecipe, verify } from '../../tools/image/verify-recipe.ts';
import { type AreaEntry, packageTar, pattern, rootfsTar, sha256, writeArea } from './inputs.ts';

const ROOT = join(import.meta.dir, '../..');
const OWN = '\t\tGPL-2.0-or-later\thttps://github.com/maci0/ad5m-emulator\n';
const MANIFEST = `path\tcomponent\tversion\tlicence\tsource
bin/*\tbusybox\t1.36\tGPL-2.0-only\thttps://busybox.net/
lib/*\tglibc\t2.25\tLGPL-2.1-or-later\thttps://www.gnu.org/software/libc/
usr/bin/*\tpython\t3.7\tPSF-2.0\thttps://www.python.org/
opt/klipper/start.sh\town${OWN}etc/init.d/S00seed\town${OWN}etc/fstab\tbuildroot\t2024\tGPL-2.0-or-later\thttps://buildroot.org/
`;
const NONE = { zero: 0, base: 0, ota: 0 };
const { offset: ROOTFS } = geo.placeOf('rootfs');
const ENV = geo.placeOf('env');

const VENDOR = { firmwareExe: pattern(3 * 4096 + 1, 2), 'run.sh': pattern(700, 3), 'auto_run.sh': pattern(5000, 4) };
const AREA: AreaEntry[] = [
  ['boot0', 16, pattern(6000, 10)],
  ['record', 24504, pattern(124, 11)],
  ['toc1', 32800, pattern(9000, 12)],
  ['env', ENV.offset / geo.SECTOR_SIZE, pattern(700, 13)],
];

let root: string;
const at = (name: string): string => join(root, name);
let summary: ReturnType<typeof makeRecipe>;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'ad5m-disk-'));
  const nim = packageTar({ 'nim/lib/libnim.so': pattern(20000, 5) });
  writeFileSync(at('ota'), packageTar({
    'software-9.9.9.tar.xz': packageTar(VENDOR),
    'kernel-1.0.0.tar.xz': packageTar({ uImage: pattern(10000, 6) }),
    'library-1.0.0.tar.xz': packageTar({ 'nim.tar': nim, 'ffstartup-arm': pattern(6001, 7) }),
  }));
  writeFileSync(at('rootfs.tar'), rootfsTar({ extra: { 'run/utmp': 'stale', THIS_IS_NOT_YOUR_ROOT_FILESYSTEM: 'note' } }));
  writeFileSync(at('newer.tar'), rootfsTar({
    extra: {
      'bin/bash': 'bash', 'bin/lsblk': 'lsblk', 'lib/libc-2.25.so': 'libc', 'usr/bin/python3.7': 'python',
      'opt/klipper/start.sh': '#!/bin/sh\npython klippy.py &\n',
      'etc/init.d/S00seed': readFileSync(join(ROOT, 'tools/rootfs/overlay/etc/init.d/S00seed')),
    },
    links: { 'usr/bin/python3': 'python3.7' },
  }));
  writeFileSync(at('manifest.tsv'), MANIFEST);
  writeArea(at('area'), AREA);
  const build = (rootfs: string, out: string, bootArea?: string): void => {
    buildDisk({ rootfs: at(rootfs), ota: at('ota'), out: at(out), ...(bootArea ? { bootArea } : {}) });
  };
  build('rootfs.tar', 'disk.img');
  build('rootfs.tar', 'elsewhere/other-name.img');
  build('rootfs.tar', 'area.img', at('area'));
  build('newer.tar', 'newer.img');
  summary = makeRecipe({ disk: at('disk.img'), ota: at('ota'), outDir: at('recipe'), manifests: [at('manifest.tsv')] });
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

function debugfs(command: string): string {
  const res = Bun.spawnSync(['debugfs', '-R', command, `${at('disk.img')}?offset=${ROOTFS}`], { timeout: 60_000 });
  if (res.exitCode !== 0) throw new Error(`debugfs: ${res.stderr.toString()}`);
  return res.stdout.toString() + res.stderr.toString();
}

/** As debugfs reads them from the image. */
function inode(path: string): [type: string, mode: number, uid: number, gid: number] {
  const words = debugfs(`stat ${path}`).split(/\s+/);
  const value = (key: string): string => {
    const i = words.indexOf(key);
    if (i < 0) throw new Error(`${path} is not in the image`);
    return words[i + 1]!;
  };
  return [value('Type:'), parseInt(value('Mode:'), 8), Number(value('User:')), Number(value('Group:'))];
}

test('mount points', () => {
  for (const [path, mode] of [['/proc', 0o755], ['/sys', 0o755], ['/dev', 0o755], ['/tmp', 0o1777], ['/dev/shm', 0o1777], ['/data', 0o755], ['/mnt', 0o755], ['/run', 0o755], ['/root', 0o755]] as const) {
    expect(inode(path), path).toEqual(['directory', mode, 0, 0]);
  }
  for (const path of ['/THIS_IS_NOT_YOUR_ROOT_FILESYSTEM', '/run/utmp']) expect(debugfs(`stat ${path}`)).toContain('File not found');
});

test('ownership', () => {
  expect(inode('/bin/su')).toEqual(['regular', 0o4755, 0, 0]);
  expect(inode('/bin/su-link')).toEqual(['regular', 0o4755, 0, 0]);
  expect(inode('/bin/owned')).toEqual(['regular', 0o644, 123, 45]);
  expect(inode('/opt/PROGRAM/software/9.9.9/firmwareExe')).toEqual(['regular', 0o775, 0, 0]);
  // The library package holds it without an execute bit in the OTA.
  expect(inode('/opt/PROGRAM/ffstartup-arm')).toEqual(['regular', 0o755, 0, 0]);
});

function opened<T>(path: string, use: (fd: number) => T, flags = 'r'): T {
  const fd = openSync(path, flags);
  try {
    return use(fd);
  } finally {
    closeSync(fd);
  }
}

test('the boot area is the only difference', () => {
  const head = (name: string): Buffer => opened(at(name), (fd) => pread(fd, 0, ROOTFS));
  const want = head('disk.img');
  want.fill(0, ENV.offset, ENV.offset + ENV.size); // no rest of the generated one
  for (const [, sector, data] of AREA) data.copy(want, sector * geo.SECTOR_SIZE);
  expect(head('area.img').equals(want)).toBe(true);
  const gpt = geo.buildPrimaryGpt().subarray(0, 1920);
  expect(want.subarray(0, 1920).equals(gpt)).toBe(true);
  expect(want.subarray(40960 * 512, 40960 * 512 + 1920).equals(gpt)).toBe(true);
  const [plain, withArea] = ['disk.img', 'area.img'].map((name) => opened(at(name), (fd) => {
    const h = new Bun.CryptoHasher('sha256');
    for (const [start, end] of dataRanges(fd, ROOTFS, statSync(at(name)).size)) h.update(`${start}-${end}`).update(pread(fd, start, end - start));
    return h.digest('hex');
  }));
  expect(plain).toBe(withArea!);
});

test('the boot area needs a manifest row per entry', () => {
  const rows = AREA.map(([name, , data]) => `boot-area/${name}\tloader\t1\tGPL-2.0-or-later\thttps://example.org/\t${sha256(data)}\n`);
  const outDir = at('area-recipe');
  const make = (text: string, area: boolean): ReturnType<typeof makeRecipe> => {
    writeFileSync(at('area.tsv'), MANIFEST.replace('source\n', 'source\tsha256\n') + text);
    return makeRecipe({ disk: at('area.img'), ota: at('ota'), outDir, manifests: [at('area.tsv')], ...(area ? { bootArea: at('area') } : {}) });
  };
  const glob = 'boot-area/*\tloader\t1\tGPL-2.0-or-later\thttps://example.org/\t\n';
  for (const [text, area] of [['', false], ['', true], [glob, true], [rows.join(''), false], [rows.slice(1).join(''), true]] as const) {
    expect(() => make(text, area)).toThrow(NotPublishable);
    expect(() => make(text, area)).toThrow('outside partitions');
    expect(readdirSync(outDir)).toEqual([]);
  }
  const made = make(rows.join(''), true);
  expect(made.local_only).toBe(false);
  expect(made.base_bytes_by_component.loader).toBeGreaterThan(AREA.reduce((sum, [, , data]) => sum + data.length, 0));
  const raw = gunzipSync(readFileSync(join(outDir, 'base.pack')));
  for (const [name, , data] of AREA) expect(raw.includes(data), name).toBe(true);
  expect(verify(at('area.img'), outDir, at('ota')).bad).toEqual(NONE);
}, 60_000);

test('only the listed boot area may be published', () => {
  const rows = loadManifest(BOOT_AREA_MANIFEST);
  expect(rows.map((e) => e.path).sort()).toEqual(['boot0', 'boot0-backup', 'env', 'env-redund', 'optee', 'optee-backup', 'sdmmc_arg', 'toc1', 'toc1-backup'].map((n) => `boot-area/${n}`));
  expect(rows.every((e) => e.sha256.length === 64)).toBe(true);
  const { boot } = JSON.parse(readFileSync(join(ROOT, 'tools/image/licence-sources.json'), 'utf8')) as { boot: Record<string, { version: string; spdx: string }> };
  expect(Object.fromEntries(rows.map((e) => [e.component, [e.version, e.licence]]))).toEqual(Object.fromEntries(Object.entries(boot).map(([n, c]) => [n, [c.version, c.spdx]])));
  const outDir = at('unlisted-area');
  expect(() => makeRecipe({ disk: at('area.img'), ota: at('ota'), outDir, manifests: [at('manifest.tsv'), BOOT_AREA_MANIFEST], bootArea: at('area') })).toThrow('outside partitions');
  expect(readdirSync(outDir)).toEqual([]);
}, 60_000);

test('vendor files come from the OTA to the last sector', () => {
  const { extents } = loadRecipe(at('recipe'));
  const rows = fileSources(at('disk.img'), extents, [...Object.keys(VENDOR), 'uImage', 'libnim.so', 'nim.tar']);
  expect(rows.length).toBeGreaterThanOrEqual(9);
  for (const { path, blocks, counts } of rows) {
    expect([counts.ota + counts.zero, counts.base], path).toEqual([blocks, 0]);
    if (!path.endsWith('nim.tar')) expect(counts.ota, path).toBe(blocks); // a tar ends in zero blocks
  }
  // 700 bytes: 2 OTA sectors, 6 zero. 5,000 bytes: 8 + 2 OTA, 6 zero.
  const raw = readFileSync(at('ota'));
  for (const [name, sectors] of [['run.sh', 2], ['auto_run.sh', 10]] as const) {
    const off = raw.indexOf(VENDOR[name]);
    const i = extents.findIndex((e) => e.src === 'ota' && e.off <= off && off < e.off + e.length);
    expect(extents[i]!.off + extents[i]!.length, name).toBe(off + sectors * 512);
    expect(extents[i + 1]!.src, name).toBe('zero');
  }
});

test('the pack holds no vendor bytes', () => {
  expect(summary.local_only).toBe(false);
  const raw = gunzipSync(readFileSync(at('recipe/base.pack')));
  expect(raw.includes(pattern(9000, 1))).toBe(true);
  for (const [name, data] of Object.entries(VENDOR)) expect([raw.includes(data.subarray(0, 64)), raw.includes(data.subarray(-64))], name).toEqual([false, false]);
});

test('an unlisted file is refused', () => {
  const make = (): unknown => makeRecipe({ disk: at('disk.img'), ota: at('ota'), outDir: at('unlisted') });
  expect(make).toThrow(NotPublishable);
  expect(make).toThrow('rootfs:/bin/su');
});

test('the verifier accepts the disk and finds changes', () => {
  expect(verify(at('disk.img'), at('recipe'), at('ota')).bad).toEqual(NONE);
  const { extents } = loadRecipe(at('recipe'));
  const changed = at('changed.img');
  expect(Bun.spawnSync(['cp', '--sparse=always', at('disk.img'), changed], { timeout: 60_000 }).exitCode).toBe(0);
  opened(changed, (fd) => {
    for (const src of ['zero', 'base', 'ota']) {
      const ext = extents.find((e) => e.src === src && e.start > ROOTFS)!;
      const last = ext.start + ext.length - 1;
      writeSync(fd, Buffer.of(pread(fd, last, 1)[0]! ^ 0xff), 0, 1, last);
    }
  }, 'r+');
  expect(verify(changed, at('recipe'), at('ota')).bad).toEqual({ zero: 1, base: 1, ota: 1 });
}, 60_000);

test('whether add-ons run is a fact of the disk', () => {
  expect(summary).toMatchObject({ add_ons_need: ['glibc 2.25', '/bin/bash', '/usr/bin/python3', '/opt/klipper/start.sh that returns'], forge_x_usb: false });
  const newer = makeRecipe({ disk: at('newer.img'), ota: at('ota'), outDir: at('newer-recipe'), manifests: [at('manifest.tsv')] });
  expect(newer).toMatchObject({ add_ons_need: [], forge_x_usb: true });
  for (const [disk, made, want] of [['disk.img', 'recipe', undefined], ['newer.img', 'newer-recipe', true]] as const) {
    const recipe = JSON.parse(readFileSync(at(`${made}/recipe.json`), 'utf8')) as Record<string, unknown>;
    expect([recipe.version, recipe.add_ons, recipe.forge_x_usb, recipe.seed]).toEqual([2, want, want, want ? 73720 : undefined]);
    expect(verify(at(disk), at(made), at('ota')).bad).toEqual(NONE);
    const wrong = at(`wrong-${made}`);
    cpSync(at(made), wrong, { recursive: true });
    for (const [field, value] of [['add_ons', !want], ['forge_x_usb', !want], ['seed', 1]] as const) {
      writeFileSync(join(wrong, 'recipe.json'), JSON.stringify({ ...recipe, [field]: value }));
      expect(() => verify(at(disk), wrong, at('ota'))).toThrow(`${field} differs`);
    }
  }
}, 60_000);

test('a second build is identical', () => {
  expect(sha256File(at('elsewhere/other-name.img'))).toBe(sha256File(at('disk.img')));
}, 60_000);

const { AD5M_ROOTFS: rootfs, AD5M_OTA: ota } = process.env;
test.skipIf(!rootfs || !ota)('two builds of the real inputs are identical', () => {
  const scratch = join(ROOT, '.scratch');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'double-'));
  try {
    const hashes = ['a.img', 'b/b.img'].map((name) => {
      buildDisk({ rootfs: rootfs!, ota: ota!, out: join(dir, name) });
      return sha256File(join(dir, name));
    });
    console.error(`double build: ${hashes.join(' ')}`);
    expect(hashes[0]).toBe(hashes[1]!);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 600_000);
