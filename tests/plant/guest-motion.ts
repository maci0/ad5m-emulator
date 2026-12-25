// The home, print and probe checks with Klipper inside the full machine.
//
// In klippy-e2e.ts Klipper is a host process beside the emulator, so a busy
// host can delay it past the 25 ms that homing with two controllers allows
// (TRSYNC_TIMEOUT in klippy/mcu.py). Here all of it runs on the virtual clock.
// The image must allow a root login without a password. The disk is not changed.
// probe goes last: it leaves the bed tilted and an axis blocked. GX is the print
// file, as in klippy.sh.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse, run, UsageError } from '../../tools/image/args.ts';
import { type Child, mustRun, start, stop } from '../lib/child.ts';
import { Console } from '../lib/console.ts';
import { controllers } from '../lib/controllers.ts';
import { QEMU, ROOT } from '../lib/paths.ts';
import { Twin } from '../lib/twin.ts';
import { now } from '../lib/wait.ts';
import { Rig } from './rig.ts';
import { MOTION } from './scenarios.ts';

const RELAY = join(import.meta.dir, 'guest_relay.py');
const PYTHON = '/opt/Python-3.7.11/bin/python3.7';
/** Seconds of the printer: the UI has started and Klipper is up. */
const READY_AT = 60;
/** The console line buffer of the guest has 4096. */
const CHUNK = 512;

interface Machine { qemu: string; kernel: string; dtb: string; disk: string; mcus: string; iap: string; icount: string }

/** Its Klipper is behind the console of the full machine. */
class Guest extends Rig {
  private constructor(dir: string, twin: Twin, private readonly qemu: Child, private readonly con: Console) {
    super(dir, twin, mustRun(qemu));
  }

  static async open(m: Machine): Promise<Guest> {
    const dir = mkdtempSync(join(ROOT, '.scratch/guest.'));
    const out = Bun.file(join(dir, 'qemu.out'));
    const qemu = start([
      m.qemu, '-M', `ad5m,twin=${dir}/twin,${controllers(m.mcus, m.iap)}`,
      '-kernel', m.kernel, '-dtb', m.dtb, '-snapshot', '-drive', `if=sd,index=0,format=raw,file=${m.disk}`,
      '-display', 'none', '-monitor', 'none', '-nic', 'none', '-icount', m.icount,
      '-chardev', `socket,id=con,path=${dir}/con,server=on,wait=on,logfile=${dir}/console.log`, '-serial', 'chardev:con',
    ], { stderr: out });
    try {
      const alive = mustRun(qemu);
      const con = await Console.open(join(dir, 'con'), now, alive);
      const guest = new Guest(dir, await Twin.open(join(dir, 'twin'), 10, alive), qemu, con);
      await guest.login();
      await guest.subscribe();
      return guest;
    } catch (e) {
      await stop(qemu);
      console.log(`logs kept in ${dir}`);
      throw e;
    }
  }

  private async login(): Promise<void> {
    await this.con.expect(/login:/, 120);
    await this.sleep(READY_AT - this.now());
    this.con.send('root\n');
    await this.con.shell();
    await this.con.run(': > /tmp/r');
    const code = readFileSync(RELAY).toString('base64');
    for (let i = 0; i < code.length; i += CHUNK) await this.con.run(`echo -n ${code.slice(i, i + CHUNK)} >> /tmp/r`);
    await this.con.run(`${PYTHON} -c "import base64;open('/tmp/r.py','wb').write(base64.b64decode(open('/tmp/r').read()))"`);
    this.con.send(`exec ${PYTHON} /tmp/r.py\n`);
    await this.con.expect(/@K up/, 60);
  }

  protected async send(request: string): Promise<void> {
    this.con.send(`${request}\n`);
  }

  protected async receive(seconds: number): Promise<string> {
    return (await this.con.expect(/@K (\{.*\})\s*\n/, seconds))[1]!;
  }

  async close(keep: boolean): Promise<void> {
    await stop(this.qemu, 5);
    this.con.close();
    if (keep) console.log(`logs kept in ${this.dir}`);
    else rmSync(this.dir, { recursive: true });
  }
}

const USAGE = `usage: bun tests/plant/guest-motion.ts --kernel uImage --dtb sunxi.dtb --disk DISK.img
  --mcus CONTROL_DIR --iap BOOTLOADER [--qemu QEMU] [--icount ARGS] [SCENARIO...]`;
await run(USAGE, async (args) => {
  const { values: o, positionals } = parse({
    args,
    allowPositionals: true,
    options: {
      kernel: { type: 'string' }, dtb: { type: 'string' }, disk: { type: 'string' }, mcus: { type: 'string' }, iap: { type: 'string' },
      qemu: { type: 'string', default: QEMU }, icount: { type: 'string', default: 'shift=1,sleep=off' },
    },
  });
  const { kernel, dtb, disk, mcus, iap } = o;
  if (!kernel || !dtb || !disk || !mcus || !iap) throw new UsageError('needed: --kernel, --dtb, --disk, --mcus, --iap');
  const names = positionals.length ? positionals : Object.keys(MOTION);
  const unknown = names.find((name) => !(name in MOTION));
  if (unknown) throw new UsageError(`no scenario ${unknown}`);
  process.env.GX ??= join(ROOT, '.scratch/factory/data/Cube-PLA-Test.gx');

  const began = now();
  const guest = await Guest.open({ qemu: o.qemu, icount: o.icount, kernel, dtb, disk: resolve(disk), mcus, iap });
  let ok = false;
  try {
    await guest.ready();
    for (const name of names) {
      await MOTION[name]!(guest);
      console.log(`ok ${name}, at virtual ${guest.now().toFixed(1)} s, wall ${(now() - began).toFixed(0)} s`);
    }
    ok = true;
  } finally {
    await guest.close(!ok);
  }
  return 0;
});
