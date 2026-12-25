// Boots the stock kernel again and again and captures a boot that stops.
//
// A boot is stalled when the console prints nothing for --quiet wall seconds
// before the login prompt, and again for that long after its state was read. The
// state is read twice, one second apart, through the gdb stub: CPU and generic
// timer registers, stacks, SMHC, UART3 and DMAC. Exits 1 if a boot stalled.
// SPDX-License-Identifier: GPL-2.0-or-later

import { closeSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { numberFrom, parse, run, UsageError } from '../../tools/image/args.ts';
import { start, stop } from '../lib/child.ts';
import { Connection } from '../lib/connection.ts';
import { QEMU } from '../lib/paths.ts';
import { now, TimeoutError } from '../lib/wait.ts';

const USAGE = `usage: bun tests/soc/stall-hunt.ts --kernel uImage --dtb sunxi.dtb --disk emmc.img --out DIR [options] [-- QEMU arguments]
  --qemu FILE   default build/native/qemu-system-arm, or AD5M_QEMU
  --boots N     default 20      --first N   number of the first one, default 0
  --quiet S     wall s without output, default 20
  --limit S     wall s for a boot, default 120`;

// T113-S3 user manual, memory map. The GIC is missing: QEMU's model needs a
// running CPU for each access and crashes on one from the gdb stub.
const REGIONS = { smhc0: [0x04020000, 40], smhc2: [0x04022000, 40], uart3: [0x02500c00, 34], dmac: [0x03002000, 16] } as const;

/** Writes the state of the machine to `file`. */
function capture(gdb: string, file: string): void {
  const script = ['set pagination off', 'set confirm off', 'set architecture armv7', `target remote ${gdb}`, 'info threads'];
  for (const cpu of [1, 2]) script.push(`thread 1.${cpu}`, 'info registers', 'info all-registers', 'x/96wx $sp');
  script.push('maintenance packet Qqemu.PhyMemMode:1');
  for (const [name, [address, words]] of Object.entries(REGIONS)) script.push(`echo \\n== ${name}\\n`, `x/${words}wx 0x${address.toString(16)}`);
  script.push('maintenance packet Qqemu.PhyMemMode:0', 'detach');
  const out = openSync(file, 'w');
  Bun.spawnSync(['gdb', '-q', '-nx', '-batch', ...script.flatMap((line) => ['-ex', line])], { stdin: 'ignore', stdout: out, stderr: out, timeout: 30_000 });
  closeSync(out);
}

interface Options { qemu: string; kernel: string; dtb: string; disk: string; out: string; quiet: number; limit: number; args: string[] }

async function boot(o: Options, n: number): Promise<string> {
  const [gdb, serial] = [join(o.out, `gdb-${n}`), join(o.out, `con-${n}`)];
  for (const path of [gdb, serial]) rmSync(path, { force: true });
  const errors = openSync(join(o.out, `boot-${n}.err`), 'w');
  const qemu = start([
    o.qemu, '-M', 'ad5m', '-kernel', o.kernel, '-dtb', o.dtb, '-drive', `if=sd,index=0,format=raw,snapshot=on,file=${o.disk}`,
    '-display', 'none', '-monitor', 'none', '-nic', 'none', '-gdb', `unix:${gdb},server=on,wait=off`, '-serial', `unix:${serial},server=on,wait=on`, ...o.args,
  ], { stderr: Bun.file(errors) });
  closeSync(errors);
  let [text, captured, slow] = ['', -1, ''];
  let line: Connection | undefined;
  try {
    const began = now();
    try {
      line = await Connection.open(serial, 0.5, 20);
    } catch {
      return 'QEMU did not start';
    }
    let last = now();
    while (!text.includes('login:')) {
      if (qemu.exitCode !== null) return `QEMU exited with ${qemu.exitCode}`;
      let data = '';
      try {
        data = (await line.read()).toString('latin1');
      } catch (e) {
        if (!(e instanceof TimeoutError)) throw e;
      }
      if (data) {
        text += data;
        last = now();
      } else if (now() - last > o.quiet) {
        if (captured === text.length) return 'STALL';
        for (const i of [1, 2]) {
          capture(gdb, join(o.out, `stall-${n}.${i}`));
          await Bun.sleep(1000);
        }
        [captured, slow, last] = [text.length, ' after a pause', now()];
      }
      if (now() - began > o.limit) return 'limit reached while still printing';
    }
    return `ok${slow}`;
  } finally {
    line?.close();
    writeFileSync(join(o.out, `boot-${n}.log`), Buffer.from(text, 'latin1'));
    await stop(qemu);
  }
}

await run(USAGE, async (args) => {
  const text = { type: 'string' } as const;
  const { values: v, positionals } = parse({
    args, allowPositionals: true,
    options: {
      qemu: { ...text, default: QEMU }, kernel: text, dtb: text, disk: text, out: text, boots: { ...text, default: '20' }, first: { ...text, default: '0' },
      quiet: { ...text, default: '20' }, limit: { ...text, default: '120' },
    },
  });
  const { kernel, dtb, disk } = v;
  if (!kernel || !dtb || !disk || !v.out) throw new UsageError('needed: --kernel, --dtb, --disk, --out');
  const out = resolve(v.out);
  mkdirSync(out, { recursive: true });
  const o = { qemu: v.qemu, kernel, dtb, disk, out, quiet: numberFrom(v.quiet), limit: numberFrom(v.limit), args: positionals };
  const [first, boots] = [numberFrom(v.first), numberFrom(v.boots)];
  let bad = 0;
  for (let n = first; n < first + boots; n++) {
    const began = now();
    const result = await boot(o, n);
    if (!result.startsWith('ok')) bad++;
    console.log(`${n}: ${result} (${(now() - began).toFixed(0)} s)`);
  }
  return bad ? 1 : 0;
});
