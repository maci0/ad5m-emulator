// One display for all downloads of a start. In a terminal its last line counts
// the bytes; elsewhere, as in a log file, only the messages are written.
// SPDX-License-Identifier: GPL-2.0-or-later

const EVERY_MS = 200;
const CLEAR = '\r\x1b[K';

export const mb = (bytes: number): string => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} kB` : `${Math.ceil(bytes / 1e6)} MB`);

export class Progress {
  private readonly files = new Map<string, { size: number; done: number }>();
  private shown = 0;

  constructor(private readonly out: Pick<NodeJS.WriteStream, 'isTTY' | 'write'> = process.stdout) {}

  /** A file that will come. All that are known before the first one make the total. */
  plan(name: string, size: number): void {
    if (!this.files.has(name)) this.files.set(name, { size, done: 0 });
  }

  /** So many bytes of `name` are there. */
  at(name: string, done: number): void {
    const file = this.files.get(name);
    if (file) file.done = done;
    if (!this.out.isTTY || Date.now() - this.shown < EVERY_MS) return;
    this.shown = Date.now();
    this.out.write(`${CLEAR}${this.text()}`);
  }

  text(): string {
    const sum = (of: 'size' | 'done') => [...this.files.values()].reduce((n, f) => n + f[of], 0);
    return `${mb(sum('done'))} of ${mb(sum('size'))}`;
  }

  /** A message, above the line that counts. */
  say(text: string): void {
    this.out.write(`${this.out.isTTY ? CLEAR : ''}${text}\n`);
  }

  /** All files are there, or the work failed. */
  end(): void {
    if (this.out.isTTY && this.shown > 0) this.out.write(CLEAR);
    this.files.clear();
    this.shown = 0;
  }
}

/** Of this process. */
export const progress = new Progress();
