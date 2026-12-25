// A small client of the GDB remote protocol, for breakpoints and registers.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Connection } from './connection.ts';

/** One stopped CPU. The guest runs only inside runTo(). */
export class GdbRemote {
  private readonly regs = new Map<string, number>();

  private constructor(private readonly link: Connection) {}

  /** Without the names of registers, which reg() needs. */
  static async attach(path: string, limit: number): Promise<GdbRemote> {
    return new GdbRemote(await Connection.open(path, limit));
  }

  static async open(path: string, limit: number): Promise<GdbRemote> {
    const gdb = await GdbRemote.attach(path, limit);
    try {
      await gdb.call('qSupported:xmlRegisters=arm;qXfer:features:read+');
      let num = 0;
      for (const [, name] of (await gdb.xml('target.xml')).matchAll(/<xi:include href="([^"]+)"/g)) {
        for (const [tag] of (await gdb.xml(name!)).matchAll(/<reg [^>]*>/g)) {
          num = Number(/\bregnum="(\d+)"/.exec(tag)?.[1] ?? num);
          gdb.regs.set(/\bname="([^"]*)"/.exec(tag)![1]!, num++);
        }
      }
    } catch (e) {
      gdb.close();
      throw e;
    }
    return gdb;
  }

  close(): void {
    this.link.close();
  }

  async call(command: string): Promise<string> {
    const sum = Buffer.from(command).reduce((a, b) => (a + b) & 0xff, 0);
    this.link.write(`$${command}#${sum.toString(16).padStart(2, '0')}`);
    const packet = (await this.link.readTo(0x23)).toString('latin1');
    await this.link.readExactly(2);
    this.link.write('+');
    return packet.slice(packet.indexOf('$') + 1, -1);
  }

  private async xml(name: string): Promise<string> {
    let out = '';
    for (;;) {
      const part = await this.call(`qXfer:features:read:${name}:${out.length.toString(16)},400`);
      if (!/^[ml]/.test(part)) throw new Error(`${name}: ${part}`);
      out += part.slice(1);
      if (part[0] === 'l') return out;
    }
  }

  private async little(command: string): Promise<number> {
    const hex = await this.call(command);
    if (!/^([0-9a-f]{2}){1,6}$/.test(hex)) throw new Error(`${command}: ${hex}`);
    const data = Buffer.from(hex, 'hex');
    return data.readUIntLE(0, data.length);
  }

  async reg(name: string): Promise<number> {
    const num = this.regs.get(name);
    if (num === undefined) throw new Error(`no register ${name}`);
    return this.little(`p${num.toString(16)}`);
  }

  async word(addr: number): Promise<number> {
    return this.little(`m${addr.toString(16)},4`);
  }

  /** Runs until the CPU is about to execute the Thumb instruction at `addr`. */
  async runTo(addr: number): Promise<void> {
    const at = addr.toString(16);
    if ((await this.call(`Z1,${at},2`)) !== 'OK') throw new Error(`no breakpoint at 0x${at}`);
    await this.call('c');
    const pc = await this.reg('pc');
    if (pc !== addr) throw new Error(`stopped at 0x${pc.toString(16)}, not 0x${at}`);
  }
}

/** r0 to r15 of one CPU of a running machine, which goes on afterwards. */
export async function registers(path: string, cpu: number, limit = 20): Promise<number[]> {
  const gdb = await GdbRemote.attach(path, limit);
  try {
    // The connection has stopped the machine.
    await gdb.call('?');
    await gdb.call(`Hg${(cpu + 1).toString(16)}`);
    const words = Buffer.from((await gdb.call('g')).slice(0, 128), 'hex');
    await gdb.call('D');
    return Array.from({ length: 16 }, (_, i) => words.readUInt32LE(4 * i));
  } finally {
    gdb.close();
  }
}
