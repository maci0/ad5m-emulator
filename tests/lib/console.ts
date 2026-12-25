// The serial console of a guest on a UNIX socket, and a root shell on it.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Connection } from './connection.ts';
import { now, TimeoutError } from './wait.ts';

export interface Answer { status: number; text: string }

export class Console {
  /** What has been read so far; reading goes on in expect() only. */
  text = '';
  private seen = 0;
  private commands = 0;
  private readonly decoder = new TextDecoder();

  private constructor(private readonly link: Connection, private readonly clock: () => number) {}

  /** Limits are in seconds of `clock`, which may throw when the machine is gone. */
  static async open(path: string, clock: () => number = now, alive?: () => void): Promise<Console> {
    return new Console(await Connection.open(path, 1, 20, alive), clock);
  }

  send(text: string): void {
    this.link.write(text);
  }

  /** The first match behind the last one. */
  async expect(pattern: RegExp, seconds: number): Promise<RegExpExecArray> {
    const end = this.clock() + seconds;
    for (;;) {
      const found = pattern.exec(this.text.slice(this.seen));
      if (found) {
        this.seen += found.index + found[0].length;
        return found;
      }
      if (this.clock() > end) throw new TimeoutError(`no ${pattern} within ${seconds} s; the console ends with:\n${this.text.slice(-1500)}`);
      try {
        const part = await this.link.read(0.1);
        if (!part.length) throw new Error(`the console has closed; it ends with:\n${this.text.slice(-1500)}`);
        this.text += this.decoder.decode(part, { stream: true });
      } catch (e) {
        if (!(e instanceof TimeoutError)) throw e;
      }
    }
  }

  /** Nothing that has come so far counts any more. For a reset: the prompt of the last start is still there. */
  async forget(): Promise<void> {
    try {
      while ((await this.link.read(0)).length);
    } catch (e) {
      if (!(e instanceof TimeoutError)) throw e;
    }
    [this.text, this.seen] = ['', 0];
  }

  /** Gives the shell a command, whose end finish() awaits. */
  begin(command: string): void {
    // Quoted, so that an echo of the command does not count.
    this.send(`${command}; echo end''${++this.commands}:$?:\n`);
  }

  /** What the last command printed, without white space around it. */
  async finish(seconds = 30): Promise<Answer> {
    const found = await this.expect(new RegExp(`([^]*?)end${this.commands}:(\\d+):`), seconds);
    return { status: Number(found[2]), text: found[1]!.replaceAll('\r', '').trim() };
  }

  async run(command: string, seconds = 30): Promise<Answer> {
    this.begin(command);
    return this.finish(seconds);
  }

  /** Until a shell answers, which may miss input typed before it runs. Then without echo and prompt. */
  async shell(seconds = 60): Promise<void> {
    const end = this.clock() + seconds;
    for (;;) {
      try {
        await this.run("stty -echo; PS1=''; PS2=''", 3);
        return;
      } catch (e) {
        if (!(e instanceof TimeoutError) || this.clock() > end) throw e;
      }
    }
  }

  close(): void {
    this.link.close();
  }
}
