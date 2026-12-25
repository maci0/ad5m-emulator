// A UNIX socket that is read on request, with a limit for every wait.
// SPDX-License-Identifier: GPL-2.0-or-later

import { connect, createServer, type Socket } from 'node:net';
import { TimeoutError, until, within } from './wait.ts';

export class Connection {
  private data: Buffer = Buffer.alloc(0);
  private ended = false;
  private wake: () => void = () => {};

  /** `limit`: seconds that one read may take. */
  constructor(readonly socket: Socket, private readonly limit: number) {
    socket.on('data', (part: Buffer) => {
      this.data = this.data.length ? Buffer.concat([this.data, part]) : part;
      this.wake();
    });
    // An error is followed by 'close'; the reader then sees the end.
    socket.on('error', () => {});
    socket.on('close', () => {
      this.ended = true;
      this.wake();
    });
    socket.on('end', () => {
      this.ended = true;
      this.wake();
    });
  }

  /**
   * Tries again until something listens at `path`, or `alive` throws.
   * `held`: nothing is read before `socket.resume()`, so the other side can
   * fill the line. A pause() after the connection comes too late for Bun.
   */
  static async open(path: string, limit: number, patience = 20, alive: () => void = () => {}, held = false): Promise<Connection> {
    const once = (): Promise<Connection | null> =>
      new Promise((done) => {
        const socket = connect(path);
        if (held) socket.pause();
        socket.once('error', () => done(null));
        socket.once('connect', () => done(new Connection(socket, limit)));
      });
    return until(`socket ${path}`, () => {
      alive();
      return once();
    }, patience);
  }

  /** The first that connects to `path` once `start` has run. */
  static async accept(path: string, limit: number, start: () => void, patience = 30): Promise<Connection> {
    const server = createServer();
    try {
      const first = new Promise<Connection>((done) => server.once('connection', (s) => done(new Connection(s, limit))));
      await new Promise<void>((done, fail) => server.once('error', fail).listen(path, done));
      start();
      return await within(`connection to ${path}`, first, patience);
    } finally {
      server.close();
    }
  }

  close(): void {
    this.socket.destroy();
  }

  write(data: string | Uint8Array): void {
    this.socket.write(data);
  }

  /** What has arrived, at least one byte; empty at the end. */
  async read(seconds = this.limit): Promise<Buffer> {
    await this.more(() => this.data.length > 0, seconds);
    return this.take(this.data.length);
  }

  /** Everything up to and with the byte `end`. */
  async readTo(end: number, seconds = this.limit): Promise<Buffer> {
    let from = 0;
    let at = -1;
    await this.more(() => {
      at = this.data.indexOf(end, from);
      from = this.data.length;
      return at >= 0;
    }, seconds);
    if (at < 0) throw new Error('the other side closed the socket');
    return this.take(at + 1);
  }

  async readExactly(size: number, seconds = this.limit): Promise<Buffer> {
    await this.more(() => this.data.length >= size, seconds);
    if (this.data.length < size) throw new Error('the other side closed the socket');
    return this.take(size);
  }

  async readLine(seconds = this.limit): Promise<string> {
    return (await this.readTo(0x0a, seconds)).toString('utf8', 0).trimEnd();
  }

  private take(size: number): Buffer {
    const out = this.data.subarray(0, size);
    this.data = this.data.subarray(size);
    return out;
  }

  /** Until `enough` or the end of the connection. */
  private async more(enough: () => boolean, seconds: number): Promise<void> {
    if (enough() || this.ended) return;
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      this.wake();
    }, seconds * 1000);
    try {
      do {
        await new Promise<void>((done) => (this.wake = done));
        if (enough() || this.ended) return;
      } while (!late);
      throw new TimeoutError(`nothing to read within ${seconds} s`);
    } finally {
      clearTimeout(timer);
      this.wake = () => {};
    }
  }
}
