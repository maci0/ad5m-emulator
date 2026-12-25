#!/usr/bin/env bun
// Writes open-blocks.tsv: 4 KiB blocks of upstream open-source releases that
// vendor files contain as well. The bytes come from a pinned release archive,
// or from a library or boot area that this repository builds from one. Only then are they
// looked up in the vendor list, so that the file holds the few blocks that
// matter. A hash reported by a scan is never an input.
//
// Usage: bun tools/verify/derive-open-blocks.ts [--check]
//   AD5M_UPSTREAM_DIR  cache of archives and built libraries
//                      (default ~/.cache/ad5m-emulator/upstream)
//   AD5M_ROOTFS_TAR    rootfs.tar of tools/rootfs, read when a built library
//                      is not in the cache yet
//   AD5M_OWN_AREA      output of tools/bootchain/own/build.sh, likewise
// Needs tar, clang and llvm-objcopy.
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { BLOCK_SIZE, encodeOpenList, HashIndex, type OpenEntry } from './hash-list.ts';

interface Component extends Omit<OpenEntry, 'block'> {
  /** File that our build makes from the archive: member of `from`. */
  built?: { from: 'AD5M_ROOTFS_TAR' | 'AD5M_OWN_AREA'; path: string; sha256: string };
  /** What is unpacked of the archive, where `built` is not set. */
  members?: readonly string[];
  /** Returns bytes made from `members`, unpacked in the directory `source`, or from the file of `built`. */
  derive(source: string, work: string): Uint8Array[];
}

/** One section of an ELF file. */
function section(name: string, elf: string, work: string): Uint8Array {
  const out = join(work, 'section.bin');
  execFileSync('llvm-objcopy', ['-O', 'binary', `--only-section=${name}`, elf, out], { timeout: 60_000 });
  return readFileSync(out);
}

type Release = Pick<Component, 'component' | 'version' | 'licence' | 'source' | 'archiveSha256'>;

/**
 * Sections of libraries built by tools/rootfs/build.sh. The release matches
 * its sources.tsv, the hashes its rootfs-manifest.tsv. Compiling a table file
 * alone gives another order of the tables, hence the whole library.
 */
function builtTables(release: Release, files: Record<string, string>, sections = ['.rodata']): Component[] {
  return Object.entries(files).map(([path, sha256]) => ({
    ...release,
    built: { from: 'AD5M_ROOTFS_TAR', path, sha256 },
    derivation: `${sections.join(' and ')} of /${path} as built by tools/rootfs/build.sh, SHA-256 ${sha256}`,
    derive: (file, work) => sections.map((name) => section(name, file, work)),
  }));
}

const KLIPPER_TMC = 'klipper-e02b725602067a2cd098a62be9a4bb10fc74a9bd/klippy/extras/tmc.py';
const LINARO_LIBRARIES = ['libc', 'libm'].map((name) => `gcc-linaro-5.3.1-2016.05-x86_64_arm-linux-gnueabi/arm-linux-gnueabi/libc/lib/${name}-2.21.so`);
/** The present one, and those of earlier releases whose packs stay on the site. */
const OWN_AREAS = [
  '791d9d763a57991e87f485b985f063bcfd6bc376912c62f617cbcfde13ef0c05',
  '36e26dbe39f855cb0bcac64f7fd06c08acc43e52b0ff3c363603314660584bc6',
  '6772dca924205d5e6716af433fc678510b356affff436910d2bc7d47236e7462',
];

/**
 * OP-TEE in the present area, built from public sources by tools/bootchain/own/optee.sh.
 * It equals the one in the printer. The owner of the project allowed these
 * bytes, and no others: docs/provenance.md, 2026-12-25.
 */
const OPTEE = { sha256: '7ccd7a54ae2142f68d6bac60e3e2b36ccbfa2ec677aa6ce84342cc6f1b821c99', size: 300_248, at: [13_551_616, 17_762_304] };

/** The boot area in `file`, without the blocks of OP-TEE if it has it. */
function withoutOptee(file: string): Uint8Array {
  const area = readFileSync(file);
  for (const at of OPTEE.at) {
    if (sha256(area.subarray(at, at + OPTEE.size)) === OPTEE.sha256) area.fill(0, at, at + OPTEE.size);
  }
  return area;
}

function optee(file: string): Uint8Array {
  const [at] = OPTEE.at;
  const bytes = readFileSync(file).subarray(at, at! + OPTEE.size);
  if (sha256(bytes) !== OPTEE.sha256) throw new Error(`${file}: no OP-TEE with SHA-256 ${OPTEE.sha256}`);
  // The rest of the last block is zero in the area.
  return Buffer.concat([bytes, Buffer.alloc(BLOCK_SIZE - (OPTEE.size % BLOCK_SIZE))]);
}

export const COMPONENTS: Component[] = [
  {
    component: 'zlib',
    version: '1.3.1',
    licence: 'Zlib',
    source: 'https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz',
    archiveSha256: '9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23',
    derivation: '.rodata of crc32.c compiled by clang for armv7a',
    members: ['crc32.c', 'crc32.h', 'zconf.h', 'zlib.h', 'zutil.h'].map((name) => `zlib-1.3.1/${name}`),
    derive(source, work) {
      const object = join(work, 'crc32.o');
      const flags = ['--target=armv7a-linux-gnueabi', '-O2', '-ffreestanding', '-DZ_SOLO', '-DZ_U4=unsigned'];
      execFileSync('clang', [...flags, '-c', join(source, 'zlib-1.3.1/crc32.c'), '-o', object], { timeout: 60_000 });
      return [section('.rodata', object, work)];
    },
  },
  {
    component: 'klipper',
    version: '0.11.0',
    licence: 'GPL-3.0-or-later',
    source: 'https://github.com/Klipper3d/klipper/archive/e02b725602067a2cd098a62be9a4bb10fc74a9bd.tar.gz',
    archiveSha256: 'ac3b216cd541c6acfb5a8f86ff3607269394e105f44a100f7ab4f00f4618b8f3',
    derivation: 'klippy/extras/tmc.py as released, padded with zeros as in a filesystem',
    members: [KLIPPER_TMC],
    derive: (source) => [
      Buffer.concat([
        readFileSync(join(source, KLIPPER_TMC)),
        Buffer.alloc(BLOCK_SIZE),
      ]),
    ],
  },
  {
    // The C library of release machine-1 is this binary. glibc 2.25 has the same tables.
    component: 'glibc',
    version: '2.21 (Linaro GCC 5.3-2016.05)',
    licence: 'LGPL-2.1-or-later',
    source: 'https://github.com/YuzukiHD/sunxi-bsp-toolchains/releases/download/1.0.0/gcc-linaro-5.3.1-2016.05-x86_64_arm-linux-gnueabi.tar.xz',
    archiveSha256: '77cccd433d680251c8b9bfa01890cb6921548513a39fac35c1f4b9f0a47e5aa4',
    derivation: '.rodata of libc-2.21.so and libm-2.21.so in the toolchain',
    members: LINARO_LIBRARIES,
    derive: (source, work) => LINARO_LIBRARIES.map((name) => section('.rodata', join(source, name), work)),
  },
  ...builtTables(
    {
      component: 'glibc', version: '2.25-a0408ec5', licence: 'LGPL-2.1-or-later',
      source: 'https://github.com/bminor/glibc/archive/a0408ec51ea862dda102482036c401d2e707e20b.tar.gz',
      archiveSha256: 'c8d491a68591b5a7ad548d56068eda407ec00b77bcdb70355addf182a1b006b1',
    },
    // Tables of tan() and exp2(): utan.tbl, utan.h and t_exp2.h in sysdeps/ieee754/dbl-64.
    { 'lib/libm-2.25.so': '220c01e99137e2935b577361425b66d7a69b1209bda0d78130df7cf78d1a4095' },
  ),
  ...builtTables(
    {
      component: 'openssl', version: '1.0.2d', licence: 'OpenSSL',
      source: 'https://www.openssl.org/source/old/1.0.2/openssl-1.0.2d.tar.gz',
      archiveSha256: '671c36487785628a703374c652ad2cebea45fa920ae5681515df25d9f2c9a8c8',
    },
    { 'opt/openssl-1.0.2d/lib/libcrypto.so.1.0.0': '38b6b7245efdde7ef3448abe0424ee98b5ae2cf166b845d103156a80f72ed982' },
    // whirlpool_block() is the same code with the same public compiler.
    ['.rodata', '.text'],
  ),
  ...builtTables(
    {
      component: 'openssl', version: '1.1.1w', licence: 'OpenSSL',
      source: 'https://www.openssl.org/source/old/1.1.1/openssl-1.1.1w.tar.gz',
      archiveSha256: 'cf3098950cb4d853ad95c0841f1f9c6d3dc102dccfcacd521d93925208b76ac8',
    },
    {
      'usr/lib/libcrypto.so.1.1': 'ebbf2afbf50daf9ae2dd143b0809a9cb1006c68be1c98b6ca5f7c1978f6a76bf',
      'usr/lib/libssl.so.1.1': '4bbb735afd3c8d15f6c4bda0cbafcdea1b9b804e0e4d84e8ef3018051deb3d23',
    },
  ),
  ...builtTables(
    {
      component: 'openssl', version: '3.6.5', licence: 'Apache-2.0',
      source: 'https://github.com/openssl/openssl/releases/download/openssl-3.6.5/openssl-3.6.5.tar.gz',
      archiveSha256: 'a2157c2830efdec3788939b00c9b0638306d3f0bbb76dc4832ee503bb397df98',
    },
    {
      'usr/lib/libcrypto.so.3': '915835525544b4a9fb300ab15e870d62acb92ec7d0a78a8c8ade2250338bf91e',
      'usr/lib/libssl.so.3': 'e51a895d243e326be65ae2152a6b2a1d14db3ebf28ab020d2ead9e9912517230',
    },
  ),
  ...builtTables(
    {
      component: 'ffmpeg', version: '4.0.2', licence: 'GPL-2.0-or-later',
      source: 'https://ffmpeg.org/releases/ffmpeg-4.0.2.tar.xz',
      archiveSha256: 'a95c0cc9eb990e94031d2183f2e6e444cc61c99f6f182d1575c433d62afb2f97',
    },
    {
      'opt/ffmpeg-4.0.2/lib/libavcodec.so.58.18.100': '85f2a3fb1f0f6d36aa741cecd4e4787d2f43cf2483705b073b1f54a71e85f4bc',
      'opt/ffmpeg-4.0.2/lib/libavformat.so.58.12.100': '2f55b5457c132b9c9e6d058d735794da6ef5a097c43e7547b9bfb69749e91696',
      'opt/ffmpeg-4.0.2/lib/libavutil.so.56.14.100': '359e3cbb3a70fce39f4b8ceb50ee85686e3bb5a9fd7ae6d76eee032cfae5b0fe',
    },
    ['.rodata', '.data'],
  ),
  ...builtTables(
    {
      component: 'x264', version: '20170101-2245-stable', licence: 'GPL-2.0-or-later',
      source: 'https://download.videolan.org/pub/videolan/x264/snapshots/x264-snapshot-20170101-2245-stable.tar.bz2',
      archiveSha256: '5eee8f922cc0b6fe81fd317515551e0371ddd9f1a24bc1afde55e33745e5e046',
    },
    { 'opt/x264/lib/libx264.so.148': 'b1bf7e9a7d998cf296da003415db80439273f7e90041d696e503bee880a39e55' },
  ),
  ...builtTables(
    {
      component: 'qt', version: '4.8.6', licence: 'LGPL-2.1-only',
      source: 'https://download.qt.io/archive/qt/4.8/4.8.6/qt-everywhere-opensource-src-4.8.6.tar.gz',
      archiveSha256: '8b14dd91b52862e09b8e6a963507b74bc2580787d171feda197badfa7034032c',
    },
    { 'opt/qt-4.8.6/lib/libQtCore.so.4.8.6': 'f2051302a3e9ce822b3f4f8396f32aa5a097b983a232c85092e87ecc498eb728' },
  ),
  // Clock and scaler tables and MMC messages. The build reads no vendor file,
  // and docs/bootchain-own-licences.md has the licence of every source file.
  ...OWN_AREAS.map((sha256): Component => ({
    component: 'u-boot', version: '2018.05-fc662c13f3fd', licence: 'GPL-2.0-only',
    source: 'https://codeload.github.com/CamelShoko/longan-t113-u-boot-2018/zip/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576',
    archiveSha256: 'd4233e9c0f3695b5adf2ec8bb385b9f0f8e4b2e87748704a22367511ecd8b0ec',
    built: { from: 'AD5M_OWN_AREA', path: 'boot-area.bin', sha256 },
    derivation: `boot-area.bin as built by tools/bootchain/own/build.sh, SHA-256 ${sha256}`,
    derive: (file) => [withoutOptee(file)],
  })),
  {
    component: 'optee', version: '3.7.0-ad5m-decomp-ae6640a3',
    licence: 'BSD-2-Clause AND BSD-3-Clause AND Apache-2.0 AND ISC AND MIT-CMU AND GPL-2.0-or-later',
    source: 'https://codeload.github.com/OP-TEE/optee_os/tar.gz/a2fa5018cb595a9cd9ab62e82c7485ca57a62084',
    archiveSha256: '1662d74cd682ebfe1d52b3ced8a61c2d490a12a011b9c4255a73bd6b460e1b58',
    built: { from: 'AD5M_OWN_AREA', path: 'boot-area.bin', sha256: OWN_AREAS[0]! },
    derivation: `optee.bin as built by tools/bootchain/own/optee.sh, SHA-256 ${OPTEE.sha256}; allowed by the owner, docs/provenance.md, 2026-12-25`,
    derive: (file) => [optee(file)],
  },
];

function cachePath(c: Component): string {
  const dir = process.env.AD5M_UPSTREAM_DIR ?? join(homedir(), '.cache/ad5m-emulator/upstream');
  mkdirSync(dir, { recursive: true });
  return join(dir, c.built ? `${c.built.sha256.slice(0, 16)}-${basename(c.built.path)}` : basename(new URL(c.source).pathname));
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Path of a checked copy of a file that our build made. */
function builtFile(c: Component, built: NonNullable<Component['built']>): string {
  const path = cachePath(c);
  if (!existsSync(path)) {
    const from = process.env[built.from];
    if (!from) throw new Error(`${path} is missing: set ${built.from} to our build of it`);
    const data = built.from === 'AD5M_OWN_AREA'
      ? readFileSync(join(from, built.path))
      : execFileSync('tar', ['-xOf', from, built.path], { timeout: 60_000, maxBuffer: 1 << 28 });
    writeFileSync(`${path}.part`, data);
    if (sha256(data) !== built.sha256) throw new Error(`${from}: ${built.path} has SHA-256 ${sha256(data)}, expected ${built.sha256}`);
    renameSync(`${path}.part`, path);
  }
  const sha = sha256(readFileSync(path));
  if (sha !== built.sha256) throw new Error(`${path}: SHA-256 is ${sha}, expected ${built.sha256}`);
  return path;
}

/** True if deriving needs no network. */
export function isCached(): boolean {
  return COMPONENTS.every((c) => existsSync(cachePath(c)));
}

async function archive(c: Component): Promise<string> {
  const path = cachePath(c);
  if (!existsSync(path)) {
    const response = await fetch(c.source, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`${c.source}: HTTP ${response.status}`);
    writeFileSync(`${path}.part`, new Uint8Array(await response.arrayBuffer()));
    renameSync(`${path}.part`, path);
  }
  const sha = sha256(readFileSync(path));
  if (sha !== c.archiveSha256) throw new Error(`${path}: SHA-256 is ${sha}, expected ${c.archiveSha256}`);
  return path;
}

export async function deriveOpenList(vendor: HashIndex): Promise<string> {
  const entries = new Map<string, OpenEntry>();
  for (const c of COMPONENTS) {
    const work = mkdtempSync(join(tmpdir(), 'ad5m-derive-'));
    try {
      let input = work;
      if (c.built) input = builtFile(c, c.built);
      else {
        if (!c.members) throw new Error(`${c.component} ${c.version}: no members`);
        // --occurrence: tar stops after the last of them, and fails if one is missing.
        execFileSync('tar', ['-xf', await archive(c), '-C', work, '--occurrence=1', ...c.members], { timeout: 300_000 });
      }
      const { derive, built: _, members: _members, ...evidence } = c;
      for (const bytes of derive(input, work)) {
        vendor.scan(bytes, ({ sha }) => {
          if (!entries.has(sha)) entries.set(sha, { block: sha, ...evidence });
        });
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return encodeOpenList([...entries.values()]);
}

if (import.meta.main) {
  const path = join(import.meta.dir, 'open-blocks.tsv');
  const text = await deriveOpenList(new HashIndex(readFileSync(join(import.meta.dir, 'vendor-hashes.bin'))));
  if (process.argv[2] === '--check') {
    if (readFileSync(path, 'utf8') !== text) {
      console.error('[derive-open-blocks] FAIL: open-blocks.tsv differs from what the releases give');
      process.exit(1);
    }
    console.log('[derive-open-blocks] OK: open-blocks.tsv is reproduced from the releases');
  } else {
    writeFileSync(path, text);
    console.log(`[derive-open-blocks] wrote ${text.trimEnd().split('\n').length - 2} entries`);
  }
}
