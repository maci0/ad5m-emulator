#!/usr/bin/env bun
// Copies a disk and takes the password from root: the tests ask klippy on the console.
// Usage: bun wasm/bench/no-password.ts DISK OUT
// Needs sfdisk and debugfs.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [disk, out] = process.argv.slice(2);
if (!disk || !out) {
  console.error('usage: bun wasm/bench/no-password.ts DISK OUT');
  process.exit(2);
}

// libext2fs takes the time of its stamps from here (e2fsprogs 1.47). A recording
// needs the same bytes, so OUT must not depend on when it was made. The value is
// the start time of wasm/test/repeat.ts.
const env = { ...process.env, E2FSPROGS_FAKE_TIME: '1798027200' };
const run = (command: string[], input = ''): string => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(command, { env, stdin: Buffer.from(input) });
  if (exitCode !== 0) throw new Error(`${command[0]}: ${stderr.toString()}`);
  return stdout.toString();
};

interface Table { partitiontable: { sectorsize?: number; partitions: { name?: string; start: number }[] } }

const part = `${out}.part`;
run(['cp', '--sparse=always', disk, part]);
const { partitiontable: table } = JSON.parse(run(['sfdisk', '-J', part])) as Table;
const root = table.partitions.find((p) => p.name === 'rootfs');
if (!root) throw new Error(`${disk} has no partition rootfs`);
const fs = `${part}?offset=${root.start * (table.sectorsize ?? 512)}`;
const read = (): string => run(['debugfs', '-R', 'cat /etc/shadow', fs]);
const shadow = read().replace(/^root:[^:]*:/m, 'root::');
const dir = mkdtempSync(join(tmpdir(), 'ad5m-shadow-'));
try {
  writeFileSync(join(dir, 'shadow'), shadow);
  run(['debugfs', '-w', '-f', '-', fs], `cd /etc\nrm shadow\nwrite ${dir}/shadow shadow\nsif shadow mode 0100600\nsif shadow uid 0\nsif shadow gid 0\n`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
if (read() !== shadow) throw new Error('the disk was not changed');
renameSync(part, out);
