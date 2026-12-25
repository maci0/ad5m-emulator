#!/usr/bin/env bun
// Makes the source archive that goes with the published OP-TEE.
//
// The archive has the release of optee_os as it was loaded and unpacked, and the
// patches, files and scripts of ad5m-decomp that the build reads, so that it can
// be built without either address. It writes nothing if a file has a notice
// against redistribution. The same input gives the same bytes.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { run, UsageError } from '../../image/args.ts';
import { find, read, refuse, write, type Files } from './source.ts';

const USAGE = `optee-source.ts optee-src.tar.gz AD5M_DECOMP OUT.tar.bz2
    AD5M_DECOMP is a clone of ad5m-decomp at the commit of optee.sh`;

const ORIGIN_SHA256 = '1662d74cd682ebfe1d52b3ced8a61c2d490a12a011b9c4255a73bd6b460e1b58';
const COMMIT = 'ae6640a3bdf45433b723dfb6fa3a4b0652950b20';
export const TOP = 'optee-3.7.0-ad5m-decomp-ae6640a3';
const PARTS = ['vendor/optee', 'tools/build/build-stock-optee.sh', 'tools/build/build-stock-optee-standby.sh'];
/** Read by a person: "for internal use only" is about a function; Apache-2.0. */
const REVIEWED: ReadonlySet<string> = new Set([256, 512].map((n) => `optee_os/lib/libmbedtls/mbedtls/include/mbedtls/sha${n}.h`));
const README = `\
Source of the OP-TEE in the boot area of ad5m-emulator.

optee-src.tar.gz  optee_os 3.7.0, commit a2fa5018cb595a9cd9ab62e82c7485ca57a62084,
                  SHA-256 ${ORIGIN_SHA256}
optee_os/         the same, unpacked
ad5m-decomp/      patches, files and scripts of https://github.com/maci0/ad5m-decomp,
                  commit ${COMMIT}

To build it, with python3, pycryptodome, pyelftools and cryptography, and the
compiler gcc-linaro-5.3.1-2016.05-x86_64_arm-linux-gnueabi:

  OPTEE_STOCK_METADATA=1 CROSS_COMPILE=.../bin/arm-linux-gnueabi- \\
    ad5m-decomp/tools/build/build-stock-optee.sh optee-src.tar.gz OUT_DIR

The licence of every file that is compiled is in docs/bootchain-own-licences.md
of https://github.com/maci0/ad5m-emulator.
`;

function git(clone: string, ...args: string[]): Buffer {
  const { success, stdout, stderr } = Bun.spawnSync(['git', '-C', clone, ...args], { timeout: 60_000, killSignal: 'SIGKILL' });
  if (!success) throw new Error(`git ${args[0]}: ${stderr}`);
  return stdout;
}

export function make(archive: string, clone: string, out: string): void {
  const data = readFileSync(archive);
  if (createHash('sha256').update(data).digest('hex') !== ORIGIN_SHA256) throw new Error(`${archive} does not have SHA-256 ${ORIGIN_SHA256}`);
  const files: Files = new Map();
  for (const [name, entry] of read(archive)) if (name) files.set(`optee_os/${name}`, entry);
  // -z: a name is not quoted.
  for (const line of git(clone, 'ls-tree', '-rz', COMMIT, '--', ...PARTS).toString().split('\0').filter(Boolean)) {
    const [, mode, blob, name] = /^\d+(\d{3}) blob (\w+)\t(.+)$/s.exec(line) ?? [];
    if (!mode || !blob || !name) throw new Error(`not a file: ${line}`);
    files.set(`ad5m-decomp/${name}`, { mode: parseInt(mode, 8), data: git(clone, 'cat-file', 'blob', blob) });
  }
  refuse(new Map([...find(files)].filter(([name, why]) => why !== 'not text' && !REVIEWED.has(name))));
  files.set('optee-src.tar.gz', { mode: 0o644, data });
  files.set('README', { mode: 0o644, data: Buffer.from(README) });
  write(files, out, TOP);
}

function main(args: string[]): number {
  const [archive, clone, out] = args;
  if (archive === undefined || clone === undefined || out === undefined || args.length !== 3) throw new UsageError('needed: three arguments');
  make(archive, clone, out);
  return 0;
}

if (import.meta.main) await run(USAGE, main);
