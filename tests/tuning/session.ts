// A native machine with Forge-X, driven by a root shell on its console and by the
// panel.
//
// The disk is disk.qcow2 in the work directory and keeps what the printer writes,
// so the steps of a trial can follow each other. Vendor bytes stay there: keep it
// in .scratch or below the build directory.
//
// AD5M_QEMU: see tests/lib/paths.ts; qemu-img is beside it. AD5M_MCU_DIR:
// directory with one Mainboard-*.bin and one Eboard-*.hex. AD5M_IAP: the eboard's
// boot loader. AD5M_ICOUNT: default shift=0,sleep=off, the clock of the browser
// and of live.ts. The defaults are what `bun tools/local.ts 5.2.0` leaves.
// SPDX-License-Identifier: GPL-2.0-or-later

import { dirname, join } from 'node:path';
import { type Answer, Console } from '../lib/console.ts';
import { QEMU, ROOT } from '../lib/paths.ts';
import { TimeoutError } from '../lib/wait.ts';
import { tool } from '../usb/files.ts';
import { Printer } from '../usb/printer.ts';

const LOCAL = join(ROOT, 'build/local');
const PROFILECTL = '/opt/config/mod/.bin/tools/overclocking/bin/t113-profilectl';
const FOLDER = '/data/.forge-x-overclocking';

/** Runs `work` with the disk DIR/disk.qcow2, and ends the machine after it. `machine` and `args` are more options of QEMU. */
export async function session(dir: string, machine: string | undefined, args: readonly string[], work: (s: Session) => Promise<void>): Promise<void> {
  const printer = await Printer.open(dir, join(dir, 'disk.qcow2'), {
    mcus: process.env.AD5M_MCU_DIR ?? join(LOCAL, 'control-5.2.0'), loader: process.env.AD5M_IAP ?? join(LOCAL, 'eboard_iap_64k.bin'),
    icount: process.env.AD5M_ICOUNT ?? 'shift=0,sleep=off', machine, args, socket: true,
  });
  try {
    const clock = (): number => printer.now();
    const s = new Session(printer, await Console.open(join(dir, 'serial'), clock, () => void clock()));
    await printer.qmp.call('cont');
    await work(s);
  } finally {
    await printer.close();
  }
}

/** A disk that keeps the changes to `base`, which stays as it is. */
export const onTop = (base: string, format: 'raw' | 'qcow2', disk: string): void =>
  void tool([join(dirname(QEMU), 'qemu-img'), 'create', '-q', '-f', 'qcow2', '-F', format, '-b', base, disk]);

// The base system runs this Python, as Recovery does. Each step of a test of
// overclocking_tests.py ends with its result.
const TESTS = `
import json, sys, time
sys.path.insert(0, "/opt/config/mod/.py")
import overclocking_tests as t
def run(work):
    began = time.monotonic()
    try:
        while True:
            next(work)
    except StopIteration as end:
        print(json.dumps(end.value), round(time.monotonic() - began, 1), "s", flush=True)
`;

export class Session {
  constructor(readonly printer: Printer, private readonly con: Console) {}

  /** Power off and on. */
  async reset(): Promise<void> {
    await this.con.forget();
    await this.printer.twin.command('RESET');
  }

  async login(limit = 300): Promise<void> {
    const { con, printer } = this;
    // Services may still print behind the prompt: ask for a new one.
    await con.expect(/login: /, limit);
    for (let more = 20; ; more--) {
      con.send('\n');
      try {
        await con.expect(/login: *$/, 3);
        break;
      } catch (e) {
        if (!(e instanceof TimeoutError) || !more) throw e;
      }
    }
    con.send('root\n');
    // The published base has no password before Forge-X, "root" with it.
    const [prompt] = await con.expect(/assword: |[#$] *$/, 20);
    if (prompt.startsWith('assword')) con.send('root\n');
    await printer.sleep(2);
    await con.shell();
    await con.run('dmesg -n 1');
  }

  /** A command in the root shell. The limit is in seconds of the printer. */
  sh(command: string, limit = 60): Promise<Answer> {
    return this.con.run(`(${command}) 2>&1 </dev/null`, limit);
  }

  /** Forge-X's tuning tool, called as its Recovery does. */
  tool(args: string, limit = 120): Promise<Answer> {
    return this.sh(`PATH=/opt/uboot:$PATH T113_STATE_DIR=${FOLDER}/profile ${PROFILECTL} ${args}`, limit);
  }

  private async python(code: string, limit: number): Promise<void> {
    const packed = Buffer.from(TESTS + code).toString('base64');
    console.log((await this.sh(`echo ${packed} | python3 -m base64 -d | python3 -`, limit)).text);
  }

  /** Forge-X's test of the CPU at this clock; without one it measures the present clock. */
  testCpu(hz?: string): Promise<void> {
    return this.python(`print("points", t.cpu_points())\nrun(t.cpu_test(${hz ?? 'None'}, 20))\n`, 1200);
  }

  /** Forge-X's whole test of the eMMC. */
  testEmmc(): Promise<void> {
    return this.python(`run(t.run("emmc-prepare", "${FOLDER}"))\nrun(t.run("emmc-integrity", "${FOLDER}"))\n`, 1200);
  }
}
