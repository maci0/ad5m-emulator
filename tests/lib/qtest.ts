// QEMU's qtest protocol: registers and memory without a guest.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Connection } from './connection.ts';

/** Virtual time moves only with step(). */
export class QtestLink {
  constructor(private readonly link: Connection) {}

  async cmd(line: string): Promise<string[]> {
    this.link.write(`${line}\n`);
    for (;;) {
      let text: string;
      try {
        text = await this.link.readLine();
      } catch (e) {
        throw new Error(`QEMU did not answer ${JSON.stringify(line)}`, { cause: e });
      }
      const [first, ...rest] = text.split(/\s+/);
      if (first === 'IRQ') continue;
      if (first !== 'OK') throw new Error(`${line}: ${text}`);
      return rest;
    }
  }

  private async value(line: string): Promise<string> {
    const [value] = await this.cmd(line);
    if (value === undefined) throw new Error(`${line}: no value`);
    return value;
  }

  async r(addr: number): Promise<number> {
    return Number(await this.value(`readl 0x${addr.toString(16)}`));
  }

  /** `value` may be negative: its low 32 bits are written. */
  async w(addr: number, value: number): Promise<void> {
    await this.cmd(`writel 0x${addr.toString(16)} 0x${(value >>> 0).toString(16)}`);
  }

  async read(addr: number, size: number): Promise<Buffer> {
    return Buffer.from((await this.value(`read 0x${addr.toString(16)} 0x${size.toString(16)}`)).slice(2), 'hex');
  }

  async write(addr: number, data: Uint8Array): Promise<void> {
    await this.cmd(`write 0x${addr.toString(16)} 0x${data.length.toString(16)} 0x${Buffer.from(data).toString('hex')}`);
  }

  async step(ns: number): Promise<void> {
    await this.cmd(`clock_step ${ns}`);
  }

  close(): void {
    this.link.close();
  }
}
