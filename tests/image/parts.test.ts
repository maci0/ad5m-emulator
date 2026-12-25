// The parts of tools/image one by one.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { readsSticks, resolve, returns } from '../../tools/image/add-ons.ts';
import { buildDisk, buildExt4, isPersonalPath, loadBootArea, patchPrinterConfig, setOemName, Staging } from '../../tools/image/build-disk.ts';
import type { FileMap, FsMap } from '../../tools/image/fsmap.ts';
import * as geo from '../../tools/image/geometry.ts';
import { globPattern } from '../../tools/image/glob.ts';
import { BOOT_AREA_MANIFEST, bootAreaRanges, Classifier, loadManifest, makeRecipe, NotPublishable, otaSources } from '../../tools/image/make-recipe.ts';
import { makeTar, readTar } from '../../tools/image/tar.ts';
import { type AreaEntry, FSTAB, packageTar, pattern, rootfsTar, sha256, writeArea } from './inputs.ts';

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'ad5m-parts-'));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('geometry', () => {
  test('partition bounds and GPT', () => {
    expect(geo.DISK_TOTAL_SIZE).toBe(7818182656);
    const [primary, backup] = [geo.buildPrimaryGpt(), geo.buildBackupGpt()];
    expect(primary.toString('hex', 0x1fe, 0x200)).toBe('55aa');
    expect(primary.toString('latin1', 512, 520)).toBe('EFI PART');
    expect(backup.length).toBe(33 * geo.SECTOR_SIZE);
    expect(backup.toString('latin1', backup.length - 512, backup.length - 504)).toBe('EFI PART');
    // The bytes of the former Python version, whose disks started in the printer.
    expect(sha256(primary)).toBe('d910c11a3a179dd0b79d2d54b7c0002b48465f1b2d385a958bcd13c00da5fc58');
    expect(sha256(backup)).toBe('979ae24e9272aa237bad9792e464c35c9cf9ddf5a4617f8c088ade3fbb4a7b46');
  });

  test('U-Boot environment', () => {
    const env = geo.buildUbootEnv(geo.DEFAULT_UBOOT_ENV, 1, 1048576);
    expect(env.length).toBe(1048576);
    expect(env.readUInt32LE(0)).toBe(crc32(env.subarray(5, 128 * 1024)));
    expect(env[4]).toBe(1);
    expect(() => geo.buildUbootEnv(['x'.repeat(128 * 1024)])).toThrow('exceeds');
  });
});

describe('add-ons', () => {
  test('a start script that returns', () => {
    expect(returns('#!/bin/sh\ncd /opt\npython klippy.py \\\n  -l log &\n# end\n')).toBe(true);
    expect(returns('#!/bin/sh\npython klippy.py\n')).toBe(false);
    expect(returns('#!/bin/sh\nexec python klippy.py &\n')).toBe(false);
    expect(returns('#!/bin/sh\n')).toBe(false);
  });

  const map = (links: Record<string, string>, ...files: string[][]): [FsMap, Map<string, FileMap>] => {
    const maps = files.map((paths): FileMap => ({ paths, size: 0, runs: [] }));
    return [{ files: maps, metadata: [], links: new Map(Object.entries(links)) }, new Map(maps.flatMap((m) => m.paths.map((p) => [p, m] as const)))];
  };

  test('links are followed and end', () => {
    const [fs, files] = map({ 'usr/bin/a': '../lib/b', 'usr/lib/b': '/bin/c', x: 'x', y: 'none' }, ['bin/c']);
    expect(['bin/c', 'usr/bin/a', 'x', 'y', 'z'].map((p) => resolve(fs, files, p))).toEqual(['bin/c', 'bin/c', null, null, null]);
  });

  test('lsblk of BusyBox reads no stick', () => {
    const reads = (links: Record<string, string>, ...files: string[][]): boolean => readsSticks(...map(links, ...files));
    expect(reads({})).toBe(false);
    expect(reads({ 'bin/lsblk': 'busybox' }, ['bin/busybox'])).toBe(false);
    expect(reads({}, ['bin/busybox', 'bin/lsblk'])).toBe(false);
    expect(reads({ 'sbin/lsblk': '../bin/busybox' }, ['bin/busybox'], ['bin/lsblk'])).toBe(false);
    expect(reads({}, ['bin/busybox'], ['bin/lsblk'])).toBe(true);
    expect(reads({ 'usr/bin/lsblk': '../../bin/busybox' }, ['bin/busybox'], ['bin/lsblk'])).toBe(true);
  });
});

describe('build', () => {
  test('the settings get a neutral identity, and the rest stays as Python wrote it', () => {
    const path = join(tmp, 'Adventurer5M.json');
    writeFileSync(path, `{
      "webConsole": {"isFirstLogin": false},
      "general": {"printerSerialNumber": "SNTEST0000042", "printerName": "SNTEST0000042", "lanCode": "deadc0de",
                  "printerLanguage": "russian", "guide": true, "firstBuild": true},
      "flashcloud": {"flashCloudStatus": true, "flashCloudAccount": "alice"},
      "polarcloud": {"polarCloudStatus": true, "polarCloudAccount": "bob"},
      "network": {"wifiStationStatus": true, "wifiHotspotStatus": true},
      "b": [1.0, 0.80000000000000004, 1e-5, 0.00012, 1E16, 123456789012345678901, -0.0, 12.50, 1e15], "a": "\\u00e9\\u007f\\ud83d\\ude00\\n", "e": {}, "l": []
    }`);
    patchPrinterConfig(path);
    const text = readFileSync(path, 'utf8');
    const out = JSON.parse(text) as Record<string, Record<string, unknown>>;
    expect(out.general).toEqual({ printerSerialNumber: 'AD5MTWIN0001', printerName: 'AD5M Twin', printerLanguage: 'english', lanCode: '00000000', guide: false, firstBuild: false });
    expect(out.flashcloud).toEqual({ flashCloudStatus: false, flashCloudAccount: '', flashCloudRegCode: '' });
    expect(out.polarcloud).toMatchObject({ polarCloudStatus: false, polarCloudAccount: '' });
    expect(out.network).toEqual({ wifiStationStatus: false, wifiHotspotStatus: false });
    expect(out.webConsole).toEqual({ isFirstLogin: true });
    // Of build_disk.py, for the same file.
    expect(sha256(text)).toBe('c27a27177bbfa82e467354dbb88adfcb086a035c8fce308c6a4854893ccc3f38');
  });

  test('personal paths', () => {
    for (const path of ['etc/MAC', 'etc/wifi/wpa_supplicant.conf', 'opt/private.pem', 'data/logFiles/foo.log', 'run/blkid/blkid.tab', 'THIS_IS_NOT_YOUR_ROOT_FILESYSTEM']) {
      expect(isPersonalPath(path), path).toBe(true);
    }
    for (const path of ['bin/busybox', 'data', 'run']) expect(isPersonalPath(path), path).toBe(false);
  });

  const ok = pattern(1000, 20);
  const env = geo.placeOf('env').offset / geo.SECTOR_SIZE;

  test('a good boot area is taken', () => {
    const good: AreaEntry[] = [['boot0', 4, ok], ['toc1', 40958, ok], ['env', env, Buffer.alloc(2048 * geo.SECTOR_SIZE)], ['env-redund', env + 2048, ok]];
    expect(loadBootArea(writeArea(join(tmp, 'good'), good))).toHaveLength(4);
  });

  const bad: [name: string, entries: AreaEntry[], message: string, change?: Record<string, unknown>][] = [
    ['hash', [['a', 16, ok]], 'SHA-256', { sha256: '0'.repeat(64) }],
    ['short', [['a', 16, ok]], 'SHA-256', { size: 1001 }],
    ['gpt', [['a', 3, ok]], 'partition table'],
    ['into-copy', [['a', 40959, ok]], 'partition table'],
    ['in-copy', [['a', 40963, ok]], 'partition table'],
    ['over-copy', [['a', 40900, Buffer.alloc(100 * geo.SECTOR_SIZE)]], 'partition table'],
    ['p1', [['a', 73727, ok]], 'partition'],
    ['before-p2', [['a', env - 1, ok]], 'partition'],
    ['p2-p3', [['a', env + 2047, ok]], 'partition'],
    ['p4', [['a', env + 4095, ok]], 'partition'],
    ['backup', [['a', geo.LBA_BACKUP_GPT_ENTRIES, ok]], 'partition'],
    ['twice', [['a', 16, ok], ['b', 17, ok]], 'overlap at sector 17'],
    ['negative', [['a', 16, ok]], 'bad sector', { file_offset: -1 }],
    ['path', [['a', 16, ok]], 'plain file name', { file: '../boot-area.bin' }],
  ];
  for (const [name, entries, message, change] of bad) {
    test(`a bad boot area is refused: ${name}`, () => {
      expect(() => loadBootArea(writeArea(join(tmp, name), entries, change))).toThrow(message);
    });
  }

  for (const [name, options] of [['/mnt', { skip: ['mnt'] }], ['/var/spool', { extra: { 'etc/fstab': `${FSTAB}tmpfs /var/spool tmpfs defaults 0 0\n` } }]] as const) {
    test(`the missing mount point ${name} stops the build`, () => {
      const dir = mkdtempSync(join(tmp, 'mount-'));
      writeFileSync(join(dir, 'ota'), packageTar({ a: 'a' }));
      writeFileSync(join(dir, 'r.tar'), rootfsTar({ ...options, skip: 'skip' in options ? [...options.skip] : [] }));
      expect(() => buildDisk({ rootfs: join(dir, 'r.tar'), ota: join(dir, 'ota'), out: join(dir, 'disk.img') })).toThrow(`mount points: ${name}`);
      // Neither an image nor the directory of the build.
      expect(readdirSync(dir).sort()).toEqual(['ota', 'r.tar']);
    });
  }

  for (const [text, named] of [['Not a directory while populating file system', true], ['No space left on device', false]] as const) {
    test(`the error of an old mke2fs names the version needed: ${named}`, () => {
      const staging = new Staging(mkdtempSync(join(tmp, 's-')));
      let error = '';
      try {
        buildExt4(staging, join(tmp, 'x.img'), 4096, '', '', 'rootfs', () => ({ status: 1, error: `mke2fs: ${text}` }));
      } catch (e) {
        error = String(e);
      }
      expect(error).toContain(text);
      expect(error.includes('1.47.1 or later')).toBe(named);
    });
  }

  test('the boot sector is the same with every version of mtools', () => {
    const image = join(tmp, 'p1.img');
    const rest = pattern(5 * 512, 22);
    for (const version of ['4048', '4050']) {
      const sector = pattern(512, 21);
      sector.write('\xeb\x58\x90MTOO', 'latin1');
      sector.write(version, 7);
      sector.writeUInt16LE(6, 50);
      writeFileSync(image, Buffer.concat([sector, rest, sector, rest]));
      setOemName(image);
      sector.write('MTOO4048', 3);
      expect(readFileSync(image).equals(Buffer.concat([sector, rest, sector, rest]))).toBe(true);
    }
    writeFileSync(image, Buffer.alloc(4096));
    expect(() => setOemName(image)).toThrow('boot sector');
  });
});

describe('recipe', () => {
  const HEAD = 'path\tcomponent\tversion\tlicence\tsource';

  test('classes', () => {
    const path = join(tmp, 'classes.tsv');
    writeFileSync(path, `${HEAD}\tsha256\nbin/*\tbusybox\t1\tGPL-2.0-only\thttps://busybox.net/\t\nlib/a.so\ta\t1\tMIT\thttps://example.org/\t${sha256('good')}\nopt/**\tx\t1\tMIT\thttps://example.org/\t\n`);
    const c = new Classifier(loadManifest(path));
    expect(c.classify('bin/busybox')).toEqual({ origin: 'busybox', kind: 'open-source' });
    expect(c.classify('lib/a.so', Buffer.from('good')).kind).toBe('open-source');
    expect(c.classify('lib/a.so', Buffer.from('patched')).kind).toBe('unknown');
    expect(c.classify('lib/b.so').kind).toBe('unknown');
    // A manifest cannot clear a vendor file.
    expect(c.classify('opt/PROGRAM/software/5.2.0/firmwareExe').kind).toBe('FlashForge');
    expect(c.classify('opt/nim/lib/libnim.so').kind).toBe('NetEase');
    // Generated files are recognised by content, not by name.
    expect(c.classify('etc/hostname', Buffer.from('ad5m-twin\n')).kind).toBe('generated');
    expect(c.classify('etc/hostname', Buffer.from('other\n')).kind).toBe('unknown');
  });

  test('globs', () => {
    const fits = (glob: string, name: string): boolean => globPattern(glob).test(name);
    expect(fits('a/*', 'a/b/c')).toBe(true);
    expect(fits('a?c', 'abc') && fits('a?c', 'a/c')).toBe(true);
    expect(fits('a.c', 'abc') || fits('a', 'ab') || fits('A', 'a')).toBe(false);
    expect(fits('[ab]x', 'bx') && fits('[!ab]x', 'cx') && !fits('[!ab]x', 'ax') && fits('[a-c]', 'b')).toBe(true);
    expect(fits('a+(b)[', 'a+(b)[')).toBe(true);
  });

  test('every known OTA has both sources', () => {
    expect(geo.KNOWN_OTA_SHA256[geo.DEFAULT_OTA_VERSION]).toBeDefined();
    for (const [version, hash] of Object.entries(geo.KNOWN_OTA_SHA256)) {
      const sources = otaSources(hash);
      expect(sources.map((s) => s.kind)).toEqual(['vendor', 'archive']);
      expect(sources.every((s) => s.url.includes(`Adventurer5MPro-${version}`))).toBe(true);
    }
    expect(otaSources('0'.repeat(64))).toEqual([]);
  });

  for (const row of ['bin/a\ta\t1\t\thttps://example.org/', 'bin/a\ta\t1\tMIT\tsomewhere', '**\ta\t1\tMIT\thttps://e.org/']) {
    test(`a manifest needs complete evidence: ${JSON.stringify(row)}`, () => {
      writeFileSync(join(tmp, 'evidence.tsv'), `${HEAD}\n${row}\n`);
      expect(() => loadManifest(join(tmp, 'evidence.tsv'))).toThrow(/incomplete|not a URL|not evidence/);
    });
  }

  test('unknown bytes are refused without allowLocal', () => {
    const dir = mkdtempSync(join(tmp, 'refuse-'));
    const [disk, ota, outDir] = [join(dir, 'disk.img'), join(dir, 'ota'), join(dir, 'out')];
    writeFileSync(disk, Buffer.concat([Buffer.alloc(4096), pattern(4096, 9)]));
    writeFileSync(ota, packageTar({ a: 'a' }));
    expect(() => makeRecipe({ disk, ota, outDir })).toThrow(NotPublishable);
    expect(() => makeRecipe({ disk, ota, outDir })).toThrow('4096');
    expect(readdirSync(outDir)).toEqual([]);
    expect(makeRecipe({ disk, ota, outDir, allowLocal: true }).local_only).toBe(true);
  });
});

describe('tar', () => {
  test('names, owners, devices and long names come back', () => {
    const long = `${'d/'.repeat(80)}é`;
    const members = [
      { name: 'dir', kind: 'directory' as const, mode: 0o1777, uid: 0, gid: 0 },
      { name: long, kind: 'file' as const, mode: 0o644, uid: 123, gid: 45, data: Buffer.from('abc') },
      { name: 'l', kind: 'symlink' as const, mode: 0o777, uid: 0, gid: 0, target: long },
      { name: 'dev', kind: 'char' as const, mode: 0o600, uid: 0, gid: 5, major: 4, minor: 64 },
    ];
    const tar = makeTar(members);
    const read = readTar(tar);
    expect(read).toMatchObject(members.map(({ name, kind, mode, uid, gid }) => ({ name, kind, mode, uid, gid })));
    expect(tar.toString('utf8', read[1]!.offset, read[1]!.offset + read[1]!.size)).toBe('abc');
    expect(read[2]!.target).toBe(long);
    expect([read[3]!.major, read[3]!.minor]).toEqual([4, 64]);
  });

  test('a damaged archive is refused', () => {
    const tar = makeTar([{ name: 'a', kind: 'file', mode: 0o644, uid: 0, gid: 0, data: Buffer.alloc(600) }]);
    expect(() => readTar(tar.subarray(0, 700))).toThrow('ends in a file');
    expect(() => readTar(tar.subarray(0, 300))).toThrow('ends in a header');
    tar[0]!++;
    expect(() => readTar(tar)).toThrow('checksum');
  });
});

// The output of tools/bootchain/own/build.sh and of tools/bootchain/build.sh.
const { AD5M_OWN_AREA: ownArea, AD5M_STOCK_AREA: stockArea } = process.env;
const accepted = (area: string): { accepted: number[]; every: number[] } => ({
  accepted: bootAreaRanges(area, new Classifier(loadManifest(BOOT_AREA_MANIFEST))).map((r) => r.off / 512),
  every: loadBootArea(area).map((p) => p.sector),
});
test.skipIf(!ownArea)('our boot area is accepted', () => {
  const found = accepted(ownArea!);
  expect(found.accepted).toEqual(found.every);
});
test.skipIf(!stockArea)("the factory's boot area is refused", () => {
  const found = accepted(stockArea!);
  // The tuning record is written by tools/bootchain/bootarea.ts for both.
  expect(found.accepted.filter((s) => s !== 24504)).toEqual([]);
  expect(found.every).toHaveLength(7);
});
