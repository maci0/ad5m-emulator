// The chamber camera of a native machine: tells when the printer's software
// waits for a picture and hands one over. Through QMP, which has one client at
// a time: from power on it is this one. Properties "wanted" and "frame" of
// qemu/overlay/hw/arm/ad5m/usb-camera.c.
// SPDX-License-Identifier: GPL-2.0-or-later

import { writeFile } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';

const OBJECT = '/machine/usb-camera';
const ANSWER_MS = 5000;
const POLL_MS = 100;

interface Waiting { done(value: unknown): void; fail(e: Error): void }

export class ChamberCamera {
  private readonly sock: Socket;
  private readonly waiting = new Map<number, Waiting>();
  private text = '';
  private next = 0;
  private broken: Error | null = null;
  private last: Promise<void> = Promise.resolve();

  /** `file`: where a picture lies while QEMU reads it. */
  constructor(qmp: string, private readonly file: string) {
    this.sock = connect(qmp);
    this.sock.on('data', (part: Buffer) => this.read(part.toString()));
    this.sock.on('error', (e) => this.end(e));
    this.sock.on('close', () => this.end(new Error('The machine has ended')));
    this.sock.write('{"execute":"qmp_capabilities"}\n');
  }

  /** Waits for the software to want a picture, at most `ms`. */
  async wanted(ms: number): Promise<boolean> {
    for (const end = performance.now() + ms; ; await Bun.sleep(POLL_MS)) {
      if (await this.ask('qom-get', { path: OBJECT, property: 'wanted' }) === true) return true;
      if (performance.now() >= end) return false;
    }
  }

  /** `jpeg`: 640x480. QEMU refuses anything else. */
  put(jpeg: Uint8Array): Promise<void> {
    // One after another: every open page sends pictures, and they share the file.
    const mine = this.last.then(async () => {
      await writeFile(this.file, jpeg, { mode: 0o600 });
      await this.ask('qom-set', { path: OBJECT, property: 'frame', value: this.file });
    });
    this.last = mine.catch(() => {});
    return mine;
  }

  /** The connection is gone, and with it the machine. */
  get ended(): boolean {
    return this.broken !== null;
  }

  close(): void {
    this.sock.destroy();
  }

  private ask(execute: string, args: Record<string, string>): Promise<unknown> {
    if (this.broken) return Promise.reject(this.broken);
    const id = this.next++;
    return new Promise((ok, bad) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        bad(new Error(`QEMU did not answer within ${ANSWER_MS / 1000} s`));
      }, ANSWER_MS);
      this.waiting.set(id, {
        done: (v) => { clearTimeout(timer); ok(v); },
        fail: (e) => { clearTimeout(timer); bad(e); },
      });
      this.sock.write(`${JSON.stringify({ execute, arguments: args, id })}\n`);
    });
  }

  private read(part: string): void {
    this.text += part;
    for (let end = this.text.indexOf('\n'); end >= 0; end = this.text.indexOf('\n')) {
      const answer = JSON.parse(this.text.slice(0, end)) as { id?: number; return?: unknown; error?: { desc: string } };
      this.text = this.text.slice(end + 1);
      const one = answer.id === undefined ? undefined : this.waiting.get(answer.id);
      if (!one) continue;
      this.waiting.delete(answer.id!);
      if (answer.error) one.fail(new Error(answer.error.desc));
      else one.done(answer.return);
    }
  }

  private end(e: Error): void {
    this.broken ??= e;
    for (const one of this.waiting.values()) one.fail(e);
    this.waiting.clear();
  }
}
