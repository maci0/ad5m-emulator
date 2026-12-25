// Restarts the printer while it writes, many times. Run by hand.
//
// IMAGE is not written. WORK_DIR gets the disk (raw, as tools/local.ts keeps it),
// the console and, for a cut that did damage, the disk of that moment. Keep it in
// .scratch, on a file system with reflinks.
//
// A cut: at a random moment of a start, with writes to the card since the last
// look some milliseconds before, the machine stops, the disk is copied, and the
// machine is reset. It then starts from that disk by itself. On the copy e2fsck
// replays the journal of both ext4 partitions and checks them. What a power cut
// always leaves (orphaned inodes, free counts of the superblock) is no damage.
// The start after the cut must reach the user interface's stage or the next cut.
//
// With --package the stock software starts once in peace. Half of the cuts come
// while the package installs, then it installs in peace, and the other half come
// in its first starts.
//
// --looks N finds more in less time: N times while the printer writes, the
// machine only pauses for a copy of its disk, which is what a power cut would
// leave.
//
// Ends at the first damage with 1 (--looks: after all). For contrast use --qemu
// with a build that lacks patches/0131-hw-sd-emmc-reliable-write.patch.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { placeOf } from '../../tools/image/geometry.ts';
import { numberFrom, parse, run, UsageError } from '../../tools/image/args.ts';
import { QEMU } from '../lib/paths.ts';
import { Random } from '../lib/random.ts';
import { now, TimeoutError } from '../lib/wait.ts';
import { newDirectory, tool } from './files.ts';
import { overlay, packageStick, Printer } from './printer.ts';

// Seconds of the printer: the time of a cut after the reset, and without any write
const [EARLIEST_S, LATEST_S, QUIET_S] = [4, 50, 60];
/** Lines of e2fsck that are no damage. */
const USUAL = new RegExp(
  '^(?:e2fsck |.*recovering journal|Setting free (?:blocks|inodes) count|Clearing orphaned inode|Pass \\d|Free (?:blocks|inodes) count wrong|Fix\\? yes|' +
    '.*FILE SYSTEM WAS MODIFIED|.*: \\d+/\\d+ files|.*Optimizing directories|\\s*$)',
);
const KERNEL = /EXT4-fs error|JBD2: .*(?:error|fail|corrupt|bad)|error loading journal|transaction \d+ was corrupt|Kernel panic|[Uu]nable to mount root|Journal checksum error/g;

const copy = (from: string, to: string): void => void tool(['cp', '--reflink=always', from, to]);

/** What e2fsck finds beyond the usual. The disk is not changed. */
function check(disk: string, qemuImg: string): string[] {
  const found: string[] = [];
  for (const name of ['rootfs', 'UDISK']) {
    // e2fsck cannot repair at an offset. qemu-img leaves the holes out.
    const part = `${disk}.${name}`;
    const { offset, size } = placeOf(name);
    tool([qemuImg, 'convert', '--image-opts', '-O', 'raw', `driver=raw,offset=${offset},size=${size},file.driver=file,file.locking=off,file.filename=${disk}`, part]);
    const { exitCode, signalCode, stdout, stderr } = Bun.spawnSync(['e2fsck', '-fy', part], { timeout: 120_000, stderr: 'pipe' });
    found.push(...`${stdout}${stderr}`.split('\n').filter((line) => !USUAL.test(line)).map((line) => `${name}: ${line}`));
    if (exitCode !== 0 && exitCode !== 1) found.push(`${name}: e2fsck ended with ${exitCode ?? signalCode}`);
    rmSync(part);
  }
  return found;
}

/** Changes with every write; the card model keeps no statistics. */
const written = (p: Printer): bigint => statSync(p.disk, { bigint: true }).mtimeNs;

class Cutter {
  count = 0;
  private read = 0;
  constructor(private readonly p: Printer, private readonly random: Random, private readonly qemuImg: string) {}

  /** Complaints of the kernel since the last call. */
  complaints(): string[] {
    const text = readFileSync(join(this.p.work, 'console.log')).subarray(this.read);
    this.read += text.length;
    return text.toString('latin1').match(KERNEL) ?? [];
  }

  /** `count` cuts, until one did damage. */
  async cut(phase: string, count: number): Promise<boolean> {
    for (let i = 0; i < count; i++) if (!(await this.one(phase))) return false;
    return true;
  }

  private async one(phase: string): Promise<boolean> {
    const { p, random } = this;
    const [began, start] = [now(), p.now()];
    const [after, delay] = [random.uniform(EARLIEST_S, LATEST_S), random.uniform(0, 20)];
    await p.sleep(after);
    const last = written(p);
    const due = p.now() + QUIET_S;
    while (written(p) === last && p.now() < due) Bun.sleepSync(2);
    const writing = written(p) !== last;
    Bun.sleepSync(delay);
    await p.qmp.call('stop');
    const [at, { boot_stage: stage }] = [p.now() - start, await p.twin.state()];
    const kept = join(p.work, `cut${String(++this.count).padStart(3, '0')}.img`);
    copy(p.disk, kept);
    await p.qmp.call('system_reset');
    await p.qmp.call('cont');
    const damage = [...check(kept, this.qemuImg), ...this.complaints().map((said) => `kernel: ${said}`)];
    console.log(`cut ${this.count} ${phase}: at ${at.toFixed(1)} s, stage ${stage}, ${writing ? 'writing' : 'quiet'}, host ${(now() - began).toFixed(0)} s: ${damage.join('; ') || 'ok'}`);
    if (!damage.length) rmSync(kept);
    return !damage.length;
  }
}

/** Checks the disk as it was at many moments of writing. */
async function look(p: Printer, looks: number, random: Random, qemuImg: string): Promise<boolean> {
  let [total, bad, last] = [0, 0, written(p)];
  const began = now();
  await p.qmp.call('cont');
  let start = p.now();
  while (total < looks) {
    const copies: { file: string; at: number }[] = [];
    const due = p.now() + QUIET_S;
    while (copies.length < Math.min(20, looks - total)) {
      if (written(p) === last) {
        if (p.now() > due) break;
        Bun.sleepSync(0.3);
        continue;
      }
      Bun.sleepSync(random.uniform(0, 2));
      await p.qmp.call('stop');
      const file = join(p.work, `look${String(total + copies.length + 1).padStart(4, '0')}.img`);
      copy(p.disk, file);
      last = written(p);
      copies.push({ file, at: p.now() });
      await p.qmp.call('cont');
    }
    if (!copies.length) throw new TimeoutError(`no write within ${QUIET_S} virtual s`);
    await p.qmp.call('stop');
    for (const { file, at } of copies) {
      total++;
      const damage = check(file, qemuImg);
      if (damage.length) {
        bad++;
        console.log(`look ${total} at v=${at.toFixed(2)} s: ${damage.join('; ')}`);
      } else rmSync(file);
    }
    // The start writes most.
    if (p.now() - start > LATEST_S) {
      await p.qmp.call('system_reset');
      start = p.now();
    }
    await p.qmp.call('cont');
  }
  console.log(`${bad} of ${total} looks with damage, v=${p.now().toFixed(0)} s, host ${(now() - began).toFixed(0)} s`);
  return !bad;
}

async function cutAll(c: Cutter, p: Printer, cuts: number, stick: string | undefined): Promise<boolean> {
  await p.qmp.call('cont');
  if (stick === undefined) {
    if (!(await c.cut('start', cuts))) return false;
  } else {
    await p.klipper();
    await p.report('stock software started');
    await p.plug(stick);
    await p.qmp.call('system_reset');
    if (!(await c.cut('install', Math.floor(cuts / 2)))) return false;
    await p.rest();
    await p.report('installed');
    await p.pull();
    await p.qmp.call('system_reset');
    if (!(await c.cut('first starts', cuts - c.count))) return false;
  }
  await p.klipper();
  await p.report(`${c.count} cuts without damage, Klipper runs`);
  const said = c.complaints();
  if (said.length) console.log(`FAIL kernel: ${said.join('; ')}`);
  return !said.length;
}

const USAGE = 'usage: bun tests/usb/cut.ts IMAGE WORK_DIR [--package FORGE_X] [--cuts N] [--looks N] [--seed N] [--qemu FILE]';
await run(USAGE, async (args) => {
  const { values: o, positionals } = parse({
    args,
    allowPositionals: true,
    options: {
      package: { type: 'string' }, cuts: { type: 'string', default: '20' }, looks: { type: 'string', default: '0' }, seed: { type: 'string', default: '1' },
      qemu: { type: 'string', default: QEMU },
    },
  });
  const [image, dir] = positionals;
  if (!image || !dir || positionals.length > 2) throw new UsageError('IMAGE and WORK_DIR are needed');
  const [cuts, looks] = [numberFrom(o.cuts), numberFrom(o.looks)];
  if (looks && o.package) throw new UsageError('--looks is for a disk without --package');
  const random = new Random(numberFrom(o.seed));
  const qemuImg = join(dirname(o.qemu), 'qemu-img');
  const work = newDirectory(dir);
  const [changed, disk] = [join(work, 'disk.qcow2'), join(work, 'disk.img')];
  overlay(resolve(image), changed, o.qemu);
  tool([qemuImg, 'convert', '-O', 'raw', changed, disk]);
  rmSync(changed);
  let stick: string | undefined;
  if (o.package) {
    stick = join(work, 'stick.img');
    packageStick(o.package, stick);
  }
  let good = false;
  const p = await Printer.open(work, disk, { program: o.qemu });
  try {
    good = looks ? await look(p, looks, random, qemuImg) : await cutAll(new Cutter(p, random, qemuImg), p, cuts, stick);
  } catch (e) {
    console.log(`FAIL ${e instanceof Error ? e.message : String(e)}; console: ${work}/console.log`);
  } finally {
    await p.close();
  }
  const left = check(disk, qemuImg);
  console.log(`disk at the end: ${left.join('; ') || 'ok'}`);
  return good && !left.length ? 0 : 1;
});
