// Downloads that notice when nothing comes any more, try again by themselves
// and go on where they stopped. Every file that a start of the printer needs
// goes through here.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * No byte for this long ends a try. A sender that lost packets repeats them
 * after about 1, 2, 4 and 8 s, so a connection that is still alive has shown
 * itself by then. The length of a download is no reason to end it.
 */
const SILENT_MS = 15_000;
/**
 * The same while other files still come from that server: with HTTP/2 it can
 * send them one after the other. At 1 Mbit/s, three pieces of 1 MiB before
 * this one take 25 s.
 */
const BEHIND_OTHERS_MS = 45_000;
/** Before the second, third, ... try. With SILENT_MS, a server that never answers is given up after 90 s. */
const RETRY_AFTER_MS = [1000, 2000, 4000, 8000];
/** A new deployment can take a moment to reach every server of the site, but a missing file stays missing. */
const TRIES_IF_MISSING = 2;
/** How often the bytes are looked at. Ticks are counted, not time: a computer that slept was not silent. */
const TICKS = 15;

export type FailureKind = 'silent' | 'coming' | 'broken' | 'status' | 'damaged';

/** A file did not come. The message is a sentence for the visitor. */
export class DownloadError extends Error {
  constructor(
    message: string,
    readonly kind: FailureKind,
    /** HTTP status, for `status`. */
    readonly status: number | null,
    /** The file is no longer on this site: the page is older than its last update. */
    readonly gone: boolean,
  ) {
    super(message);
    this.name = 'DownloadError';
  }
}

export interface FetchBytesOptions {
  range?: { offset: number; length: number } | undefined;
  /** What the file is, for the visitor: "The emulator". The name of the file is added. */
  what?: string | undefined;
  /** Hex, of the content or of the range. Other content counts as a failed try. */
  sha256?: string | undefined;
  /** Bytes of the content, if known. */
  size?: number | undefined;
  signal?: AbortSignal | undefined;
  /** Bytes so far. It falls when a file has to come again from its start. */
  onProgress?: ((done: number) => void) | undefined;
  /** A try failed and another one follows, or null: bytes come again. */
  onTrouble?: ((text: string | null) => void) | undefined;
  /** Tries for a file that the server does not have. */
  triesIfMissing?: number | undefined;
  /** Tries for a file whose content is wrong. All, if not given: a small file costs little. */
  triesIfDamaged?: number | undefined;
  retryAfterMs?: readonly number[] | undefined;
  silentMs?: number | undefined;
  behindOthersMs?: number | undefined;
  fetch?: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(data));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Pieces that have come from each server, in this thread. */
const pieces = new Map<string, number>();

/** Why one try failed, as the end of "FILE could not be loaded from SERVER: ". */
class Failure extends Error {
  constructor(readonly kind: FailureKind, message: string, readonly status: number | null = null, readonly tries = Infinity) {
    super(message);
  }
}

const here = (): string | undefined => globalThis.location?.href;

function serverName(url: URL): string {
  return /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/.test(url.hostname) ? 'this computer' : url.hostname;
}

/** The program of tools/bridge/live.ts has the file, but still downloads it, however long that takes. */
export const isComing = (res: Pick<Response, 'status' | 'headers'>, url: string): boolean =>
  res.status === 503 && res.headers.has('Retry-After') && serverName(new URL(url, here())) === 'this computer';

/** `ours`: tools/bridge/live.ts, which answers 502 for a file that it could not download. */
const failed = (status: number, ours: boolean, triesIfMissing: number, what = ''): Failure =>
  new Failure('status', ours && status === 502 ? 'it is not here yet, and the terminal says why it could not be downloaded' : `the server answered HTTP ${status}${what}`, status,
    status === 404 || status === 410 ? triesIfMissing : status >= 500 || status === 408 || status === 429 ? Infinity : 1);

async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/**
 * The body of `url`, or `range` of it. A failed try is repeated, from the last
 * byte that came if the server takes a range. Only tries in a row without a
 * new byte count. Rejects with DownloadError, or with the reason of `signal`.
 */
export async function fetchBytes(url: string, o: FetchBytesOptions = {}): Promise<ArrayBuffer> {
  const { range, signal, triesIfMissing = TRIES_IF_MISSING, retryAfterMs = RETRY_AFTER_MS, silentMs = SILENT_MS, behindOthersMs = BEHIND_OTHERS_MS } = o;
  const doFetch = o.fetch ?? ((u: string, init: RequestInit) => fetch(u, init));
  const address = new URL(url, here());
  const { origin } = address;
  const from = range?.offset ?? 0;
  const want = range?.length ?? o.size;
  let parts: Uint8Array[] = [];
  let done = 0;
  let resumes = true;
  let troubled = false;

  const restart = () => {
    parts = [];
    done = 0;
    o.onProgress?.(0);
  };

  /** One request. Settles when the body has ended. */
  async function once(again: boolean): Promise<void> {
    const control = new AbortController();
    const stop = () => control.abort(signal!.reason);
    signal?.throwIfAborted();
    signal?.addEventListener('abort', stop, { once: true });
    let quiet = 0;
    let quietServer = 0;
    let seen = pieces.get(origin);
    const tick = silentMs / TICKS;
    const watch = setInterval(() => {
      const now = pieces.get(origin);
      quietServer = now === seen ? quietServer + tick : 0;
      seen = now;
      quiet += tick;
      if (quiet >= behindOthersMs || (quiet >= silentMs && quietServer >= silentMs)) {
        control.abort(new Failure('silent', `no data came for ${Math.max(1, Math.round(Math.min(quiet, behindOthersMs) / 1000))} seconds`));
      }
    }, tick);
    // A stand-in for fetch may not obey the signal.
    const ended = new Promise<never>((_, reject) => {
      control.signal.addEventListener('abort', () => reject(control.signal.reason), { once: true });
    });
    ended.catch(() => {});
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const ranged = range !== undefined || done > 0;
      const ask = (fresh: boolean) => Promise.race([ended, doFetch(url, {
        // One Range header with one range is CORS-safelisted. Any other
        // header would force a preflight, which FlashForge's server rejects.
        ...(ranged && { headers: { Range: `bytes=${from + done}-${range ? from + range.length - 1 : ''}` } }),
        // The cache may hold what was wrong, or wait for the request that hung.
        ...(fresh && { cache: 'reload' as const }),
        signal: control.signal,
      })]);
      let res = await ask(again);
      if (range && res.status === 200 && !again) {
        // Chromium asks with If-Range for more of a file that it has parts of. After a new deployment
        // of the site, which changes every ETag, the answer to that is the whole file.
        void res.body?.cancel().catch(() => {});
        res = await ask(true);
      }
      quiet = 0;
      const whole = ranged && range === undefined && res.status === 200;
      const start = /^bytes (\d+)-/.exec(res.headers.get('Content-Range') ?? '')?.[1];
      if (ranged && range === undefined && !whole && (res.status === 416
        || (res.status === 206 && (res.headers.has('Content-Encoding') || (start !== undefined && Number(start) !== done))))) {
        // This server cannot go on with this file.
        void res.body?.cancel().catch(() => {});
        resumes = false;
        throw new Failure('broken', 'the connection broke off');
      }
      // Chromium answers so for a whole file of which it has every part, once they are out of date. Only a known size tells that it is whole.
      const fromParts = !ranged && want !== undefined && res.status === 206;
      if (isComing(res, url)) {
        void res.body?.cancel().catch(() => {});
        throw new Failure('coming', 'it is still being downloaded', 503);
      }
      if (whole) restart();
      else if (!fromParts && res.status !== (ranged ? 206 : 200)) {
        void res.body?.cancel().catch(() => {}); // a 200 would send the whole file
        throw failed(res.status, serverName(address) === 'this computer', triesIfMissing, ranged && res.status === 200 ? ' to a range request' : '');
      }
      reader = res.body?.getReader() ?? null;
      while (reader) {
        const { done: end, value } = await Promise.race([ended, reader.read()]);
        if (end) break;
        if (value.length === 0) continue;
        quiet = 0;
        pieces.set(origin, (pieces.get(origin) ?? 0) + 1);
        parts.push(value);
        done += value.length;
        if (troubled) {
          troubled = false;
          o.onTrouble?.(null);
        }
        o.onProgress?.(done);
        if (want !== undefined && done > want) break;
      }
      if (want !== undefined && done < want) throw new Failure('broken', 'the connection broke off');
    } catch (e) {
      signal?.throwIfAborted();
      if (e instanceof Failure) throw e;
      // Browsers tell a refusal by CORS and a dead network in the same way.
      throw new Failure('broken', done > 0 ? 'the connection broke off' : 'the server could not be reached');
    } finally {
      clearInterval(watch);
      signal?.removeEventListener('abort', stop);
      control.abort();
      void reader?.cancel().catch(() => {});
    }
  }

  let furthest = 0;
  let tries = 0;
  for (let again = false; ; again = true) {
    let failure: Failure;
    try {
      await once(again);
      const data = new Uint8Array(done);
      let at = 0;
      for (const p of parts) {
        data.set(p, at);
        at += p.length;
      }
      if ((want === undefined || done === want) && (o.sha256 === undefined || (await sha256Hex(data)) === o.sha256)) return data.buffer;
      restart();
      failure = new Failure('damaged', 'the data is not that of the original file (checksum)', null, o.triesIfDamaged);
    } catch (e) {
      if (!(e instanceof Failure)) throw e;
      failure = e;
    }
    const coming = failure.kind === 'coming';
    // A download that gets further goes on, however often it breaks. To wait for the program on this computer is no try.
    if (!coming) tries = done > furthest ? 1 : tries + 1;
    furthest = Math.max(furthest, done);
    // A range is short, and its server is known to take ranges.
    if (!resumes && done > 0) restart();
    const name = address.pathname.slice(address.pathname.lastIndexOf('/') + 1);
    const file = o.what === undefined ? name : `${o.what} (${name})`;
    const wait = retryAfterMs[coming ? 0 : tries - 1];
    if (wait === undefined || (!coming && tries >= failure.tries)) {
      const gone = failure.status === 404 || failure.status === 410;
      throw new DownloadError(gone && here() !== undefined && origin === new URL(here()!).origin
        ? `${file} is no longer on this site. The site was updated after this page was opened. Reload the page.`
        : `${file} could not be loaded from ${serverName(address)}: ${failure.message}${tries > 1 ? `, ${tries} times in a row` : ''}.`,
      failure.kind, failure.status, gone && here() !== undefined && origin === new URL(here()!).origin);
    }
    troubled = true;
    o.onTrouble?.(coming ? `${file} is still being downloaded by the program on this computer. Its terminal says what it does.`
      : `${file}, from ${serverName(address)}: ${failure.message}. Trying again.`);
    await pause(wait, signal);
  }
}

/** What stands between a start and its files. */
export interface Trouble {
  text: string;
  /** `again`: it is tried again by itself. `stopped`: only after Patience.again(). `gone`: the page has to be loaded anew. */
  state: 'again' | 'stopped' | 'gone';
}

/** For a file that no visitor waits for: gives up instead. */
export function impatient(): Patience {
  const control = new AbortController();
  return new Patience((t) => { if (t && t.state !== 'again') control.abort(new Error(t.text)); }, control.signal);
}

/**
 * Downloads for one purpose. A file that finally failed waits here for the
 * visitor, so that nothing is lost of what the others have loaded.
 */
export class Patience {
  private readonly troubles = new Map<symbol, Trouble>();
  private wake = new Set<() => void>();
  private told = '';

  /** `tell` hears the worst trouble, or null. After `byItselfMs` a stopped file is tried again without the visitor. */
  constructor(
    private readonly tell: (t: Trouble | null) => void,
    private readonly signal?: AbortSignal,
    private readonly byItselfMs?: number,
  ) {}

  /** The visitor wants another try. */
  again(): void {
    for (const f of [...this.wake]) f();
  }

  /** Rejects only when the signal ends it. */
  async get(url: string, o: Omit<FetchBytesOptions, 'signal' | 'onTrouble'> = {}): Promise<ArrayBuffer> {
    const id = Symbol(url);
    return this.until(id, () => fetchBytes(url, {
      ...o, signal: this.signal, onTrouble: (text) => this.set(id, text === null ? null : { text, state: 'again' }),
    }));
  }

  /** Repeats `run` after each DownloadError once someone wants it. */
  async until<T>(id: symbol, run: () => Promise<T>): Promise<T> {
    try {
      for (;;) {
        try {
          return await run();
        } catch (e) {
          if (!(e instanceof DownloadError)) throw e;
          this.set(id, { text: e.message, state: e.gone ? 'gone' : 'stopped' });
          await this.wanted();
          this.set(id, null);
        }
      }
    } finally {
      this.set(id, null);
    }
  }

  set(id: symbol, t: Trouble | null): void {
    if (t) this.troubles.set(id, t);
    else this.troubles.delete(id);
    const all = [...this.troubles.values()];
    const worst = all.find((x) => x.state === 'gone') ?? all.find((x) => x.state === 'stopped') ?? all[0] ?? null;
    const words = worst ? worst.state + worst.text : '';
    if (words === this.told) return;
    this.told = words;
    this.tell(worst);
  }

  private wanted(): Promise<void> {
    return new Promise((resolve, reject) => {
      const { signal } = this;
      const end = (settle: () => void) => {
        clearTimeout(timer);
        this.wake.delete(go);
        signal?.removeEventListener('abort', stop);
        settle();
      };
      const go = () => end(resolve);
      const stop = () => end(() => reject(signal!.reason));
      const timer = this.byItselfMs === undefined ? undefined : setTimeout(go, this.byItselfMs);
      this.wake.add(go);
      if (signal?.aborted) stop();
      else signal?.addEventListener('abort', stop, { once: true });
    });
  }
}
