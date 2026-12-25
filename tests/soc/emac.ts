// The Ethernet port of the T113 without a guest. The register names are those of
// the BSP driver sunxi-gmac.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Connection } from '../lib/connection.ts';
import { until } from '../lib/wait.ts';
import { DRAM, Machine, newDirectory, words } from './machine.ts';

export const EMAC = 0x04500000;
export const [CTL1, STA, EN] = [EMAC + 0x04, EMAC + 0x08, EMAC + 0x0c];
export const [TX0, TX1, TX_LIST] = [EMAC + 0x10, EMAC + 0x14, EMAC + 0x20];
export const [RX0, RX1, RX_LIST] = [EMAC + 0x24, EMAC + 0x28, EMAC + 0x34];
export const [FILTER, HASH0, HASH1] = [EMAC + 0x38, EMAC + 0x40, EMAC + 0x44];
export const [MII_CMD, MII_DATA] = [EMAC + 0x48, EMAC + 0x4c];
const [ADDR_HI, ADDR_LO] = [EMAC + 0x50, EMAC + 0x54];
export const [TX_CUR, RX_CUR] = [EMAC + 0xb4, EMAC + 0xc4];

export const [ENABLE, DMA_ON, START] = [0x80000000, 1 << 30, 0x80000000];
export const [OWN, FIRST, LAST, INT] = [0x80000000, 1 << 29, 1 << 30, 0x80000000];
export const CHECKSUM = 3 << 27;
export const [INT_TX, INT_TX_UA, INT_RX, INT_RX_UA] = [1, 1 << 2, 1 << 8, 1 << 9];
export const [RX_FIRST, RX_LAST, RX_NO_BUF, RX_ERROR] = [1 << 9, 1 << 8, 1 << 14, 1 << 15];
export const RESET_CTL1 = 0x08000000;

export const MAC = Buffer.from('02ad5e000001', 'hex');
export const [RING, BUFS] = [DRAM + 0x10000, DRAM + 0x100000];

/** What is behind the port: a stream with the length before each frame. */
export class Wire {
  constructor(private readonly link: Connection) {}

  send(frame: Uint8Array): void {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(frame.length);
    this.link.write(Buffer.concat([size, frame]));
  }

  async receive(seconds = 10): Promise<Buffer> {
    const size = (await this.link.readExactly(4, seconds)).readUInt32BE();
    return this.link.readExactly(size, seconds);
  }

  /** Bytes that the port has not taken yet and this computer does not hold for it. */
  get waiting(): number {
    return this.link.socket.writableLength;
  }

  close(): void {
    this.link.close();
  }
}

export interface Port { q: Machine; wire: Wire }

export async function port(...args: string[]): Promise<Port> {
  const path = `${newDirectory()}/net`;
  const q = await Machine.start(args, { nic: ['-netdev', `stream,id=n,server=on,addr.type=unix,addr.path=${path}`, '-net', 'nic,model=emac,netdev=n'] });
  await q.qmp('query-status');
  const wire = new Wire(await Connection.open(path, 10));
  // Until then QEMU drops what the port sends.
  await q.event('NETDEV_STREAM_CONNECTED');
  return { q, wire };
}

export async function mdio(q: Machine, phy: number, reg: number, value?: number): Promise<number> {
  if (value !== undefined) await q.w(MII_DATA, value);
  await q.w(MII_CMD, (phy << 12) | (reg << 4) | (value === undefined ? 0 : 2) | 1);
  if ((await q.r(MII_CMD)) & 1) throw new Error('the MDIO bus stays busy');
  return q.r(MII_DATA);
}

/** Descriptor `i` of the ring. */
export const descriptor = (q: Machine, i: number, ...values: number[]): Promise<void> => q.write(RING + 16 * i, words(...values));

/** A receive ring whose last descriptor points to the first. Buffer `i` is at BUFS + 0x1000 * i. */
export async function receiveOn(q: Machine, sizes: readonly number[]): Promise<void> {
  for (const [i, size] of sizes.entries()) await descriptor(q, i, OWN, size, BUFS + 0x1000 * i, RING + 16 * ((i + 1) % sizes.length));
  await q.w(ADDR_HI, MAC.readUInt16LE(4));
  await q.w(ADDR_LO, MAC.readUInt32LE(0));
  await q.w(RX_LIST, RING);
  await q.w(RX1, DMA_ON);
  await q.w(RX0, ENABLE);
}

export async function transmitOn(q: Machine): Promise<void> {
  await q.w(TX_LIST, RING);
  await q.w(TX0, ENABLE);
  await q.w(TX1, DMA_ON | START);
}

/** Frames arrive through QEMU's main loop, so this waits a moment for them. */
export async function set(q: Machine, reg: number, mask: number): Promise<void> {
  await until(`0x${mask.toString(16)} in register 0x${reg.toString(16)}`, async () => ((await q.r(reg)) & mask) !== 0, 10, 0.005);
}
