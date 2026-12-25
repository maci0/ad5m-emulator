// A client of QEMU's machine protocol.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Connection } from './connection.ts';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export class QmpError extends Error {
  /** `kind`: what QMP calls the class, for example CommandNotFound. */
  constructor(message: string, readonly kind: string) {
    super(message);
  }
}

const isObject = (v: Json | undefined): v is { [key: string]: Json } => typeof v === 'object' && v !== null && !Array.isArray(v);

export class Qmp {
  /** Events that came while a command waited for its answer. */
  readonly events: { [key: string]: Json }[] = [];
  private turn: Promise<unknown> = Promise.resolve();

  private constructor(private readonly link: Connection) {}

  static async open(path: string, limit = 30, alive?: () => void): Promise<Qmp> {
    const qmp = new Qmp(await Connection.open(path, limit, 20, alive));
    try {
      await qmp.link.readLine();
      await qmp.call('qmp_capabilities');
    } catch (e) {
      qmp.close();
      throw e;
    }
    return qmp;
  }

  /** One command on a connection of its own. */
  static async once(path: string, command: string, args: Record<string, Json> = {}, limit = 20): Promise<Json> {
    const qmp = await Qmp.open(path, limit);
    try {
      return await qmp.call(command, args);
    } finally {
      qmp.close();
    }
  }

  /** What the command returns. Throws a QmpError with QEMU's text. Commands wait for the ones before them. */
  call(command: string, args: Record<string, Json> = {}): Promise<Json> {
    const answer = this.turn.then(() => this.ask(command, args));
    this.turn = answer.catch(() => {});
    return answer;
  }

  private async ask(command: string, args: Record<string, Json>): Promise<Json> {
    this.link.write(`${JSON.stringify({ execute: command, arguments: args })}\n`);
    for (;;) {
      const reply = JSON.parse(await this.link.readLine()) as Json;
      if (!isObject(reply)) throw new Error(`${command}: not an answer: ${JSON.stringify(reply)}`);
      if (isObject(reply.error)) throw new QmpError(`${command}: ${String(reply.error.desc)}`, String(reply.error.class));
      if (reply.return !== undefined) return reply.return;
      this.events.push(reply);
    }
  }

  close(): void {
    this.link.close();
  }
}
