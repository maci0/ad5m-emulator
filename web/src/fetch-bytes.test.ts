// Against a local server that stalls, breaks off, refuses and sends wrong bytes.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, expect, test } from 'bun:test';
import { DownloadError, fetchBytes, type FetchBytesOptions, Patience, sha256Hex, type Trouble } from './fetch-bytes';

const TEXT = '0123456789';
const limits = { retryAfterMs: [1, 1, 1, 1], silentMs: 150, behindOthersMs: 450 };
/** Ends the connection that breaks, once its bytes have been read. */
let arrived: (() => void) | null = null;
const servers: { stop(force: boolean): unknown }[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop(true);
});

/**
 * What one request gets: a status; the first bytes of what it asked for, and
 * then nothing ("stall") or the end of the connection ("break"); other bytes;
 * the whole file although a range was asked for; or, without a word, all of it.
 */
type Answer = number | 'coming' | { stall: number } | { break: number } | 'wrong' | 'whole' | 'good';

/** Raw TCP, since a HTTP server ends its answers properly. Repeats the last answer. */
function serve(...answers: Answer[]) {
  const ranges: (string | null)[] = [];
  const server = Bun.listen({
    hostname: '127.0.0.1', port: 0,
    socket: {
      data(socket, request) {
        const range = /^range: bytes=(\d+)-(\d*)/im.exec(request.toString());
        ranges.push(range ? `${range[1]}-${range[2]}` : null);
        const a = answers[Math.min(ranges.length, answers.length) - 1]!;
        if (typeof a === 'number') {
          socket.end(`HTTP/1.1 ${a} No\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
          return;
        }
        if (a === 'coming') {
          socket.end('HTTP/1.1 503 No\r\nRetry-After: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
          return;
        }
        const from = Number(range?.[1] ?? 0);
        const to = range?.[2] ? Number(range[2]) + 1 : TEXT.length;
        const ranged = range !== null && a !== 'whole';
        const body = a === 'wrong' ? 'x'.repeat(to - from) : ranged ? TEXT.slice(from, to) : TEXT;
        const head = `HTTP/1.1 ${ranged ? `206 Partial\r\nContent-Range: bytes ${from}-${to - 1}/${TEXT.length}` : '200 OK'}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`;
        if (typeof a !== 'object') socket.end(head + body);
        else if ('break' in a) {
          socket.write(head + body.slice(0, a.break));
          // Bytes that arrive together with the end are dropped by the reader.
          arrived = () => socket.end();
        }
        else socket.write(a.stall < 0 ? '' : head + body.slice(0, a.stall));
      },
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/dir/file.bin`, ranges };
}
const text = async (url: string, o: FetchBytesOptions = {}) => new TextDecoder().decode(await fetchBytes(url, {
  ...limits, ...o,
  onProgress(done) {
    o.onProgress?.(done);
    if (done === 0) return;
    arrived?.();
    arrived = null;
  },
}));
const failure = async (url: string, o: FetchBytesOptions = {}): Promise<DownloadError> => {
  const e = await text(url, o).then((t) => new Error(`came: ${t}`), (x: unknown) => x);
  if (!(e instanceof DownloadError)) throw e;
  return e;
};
const right = await sha256Hex(new TextEncoder().encode(TEXT));

test('tries again after a passing server error', async () => {
  for (const status of [408, 429, 500, 503]) {
    const { url, ranges } = serve(status, status, 'good');
    expect(await text(url)).toBe(TEXT);
    expect(ranges.length).toBe(3);
  }
});

test('waits as long as the program on this computer still downloads the file, but not for one that fails', async () => {
  const { url, ranges } = serve(...Array<Answer>(12).fill('coming'), 'good');
  const said: (string | null)[] = [];
  expect(await text(url, { what: 'Open software', onTrouble: (t) => said.push(t) })).toBe(TEXT);
  expect(ranges.length).toBe(13);
  expect(new Set(said)).toEqual(new Set(['Open software (file.bin) is still being downloaded by the program on this computer. Its terminal says what it does.', null]));
  const fails = serve('coming', 502, 'coming', 502, 502, 'coming', 502, 502);
  expect(await failure(fails.url)).toMatchObject({ kind: 'status', status: 502 });
  expect(fails.ranges.length).toBe(8);
});

test('a server that never answers is asked again', async () => {
  const { url, ranges } = serve({ stall: -1 }, 'good');
  const said: (string | null)[] = [];
  expect(await text(url, { what: 'The emulator', onTrouble: (t) => said.push(t) })).toBe(TEXT);
  expect(ranges.length).toBe(2);
  expect(said).toEqual(['The emulator (file.bin), from this computer: no data came for 1 seconds. Trying again.', null]);
});

test('goes on after the last byte when the data stops or the connection breaks', async () => {
  for (const first of [{ stall: 4 }, { break: 4 }]) {
    const { url, ranges } = serve(first, 'good');
    expect(await text(url, { sha256: right, size: 10 })).toBe(TEXT);
    expect(ranges).toEqual([null, '4-']);
    const part = serve(first, 'good');
    expect(await text(part.url, { range: { offset: 2, length: 6 } })).toBe('234567');
    expect(part.ranges).toEqual(['2-7', '6-7']);
  }
});

test('starts anew when the server does not take a range', async () => {
  const progress: number[] = [];
  const { url } = serve({ break: 4 }, 'whole');
  expect(await text(url, { size: 10, onProgress: (n) => progress.push(n) })).toBe(TEXT);
  expect(progress).toEqual([4, 0, 10]);
  const refuses = serve({ break: 4 }, 416, 'good');
  expect(await text(refuses.url, { size: 10 })).toBe(TEXT);
  expect(refuses.ranges).toEqual([null, '4-', null]);
});

test('wrong bytes are loaded again, and never returned', async () => {
  const { url, ranges } = serve('wrong', 'good');
  expect(await text(url, { sha256: right })).toBe(TEXT);
  expect(ranges).toEqual([null, null]);
  const e = await failure(serve('wrong').url, { sha256: right });
  expect(e.kind).toBe('damaged');
});

test('a download that gets further is not given up, however often it breaks', async () => {
  const { url, ranges } = serve({ break: 1 });
  expect(await text(url, { size: 10, retryAfterMs: [1] })).toBe(TEXT);
  expect(ranges.length).toBe(10);
});

test('gives up in the end and says which file, from where and why', async () => {
  const { url, ranges } = serve(503);
  expect((await failure(url, { what: 'The emulator' })).message).toBe('The emulator (file.bin) could not be loaded from this computer: the server answered HTTP 503, 5 times in a row.');
  expect((await failure(serve(502).url, { what: 'The emulator' })).message).toBe('The emulator (file.bin) could not be loaded from this computer: it is not here yet, and the terminal says why it could not be downloaded, 5 times in a row.');
  expect(ranges.length).toBe(5);
  expect(await failure(serve({ stall: -1 }).url, { retryAfterMs: [1] })).toMatchObject({ kind: 'silent' });
  const dead = serve('good');
  await servers.pop()!.stop(true);
  expect((await failure(dead.url)).message).toContain('the server could not be reached');
});

test('a missing file is asked for twice, other refusals once', async () => {
  for (const [status, times] of [[404, 2], [403, 1]] as const) {
    const { url, ranges } = serve(status);
    expect(await failure(url)).toMatchObject({ status, gone: false });
    expect(ranges.length).toBe(times);
  }
  const { url, ranges } = serve(404, 'good');
  expect(await failure(url, { triesIfMissing: 1 })).toMatchObject({ status: 404 });
  expect(ranges.length).toBe(1);
});

test('a missing file of the own site means that the page is old', async () => {
  const { url } = serve(404);
  Object.defineProperty(globalThis, 'location', { value: { href: new URL('/', url).href }, configurable: true });
  try {
    const e = await failure(url);
    expect(e.gone).toBe(true);
    expect(e.message).toBe('file.bin is no longer on this site. The site was updated after this page was opened. Reload the page.');
  } finally {
    Reflect.deleteProperty(globalThis, 'location');
  }
});

test('reads a range, and refuses a whole file in its place', async () => {
  const range = { offset: 2, length: 3 };
  expect(await text(serve(503, 'good').url, { range })).toBe('234');
  const { url, ranges } = serve('whole');
  expect((await failure(url, { range })).message).toContain('HTTP 200 to a range request');
  expect(ranges.length).toBe(2);
});

test('asks past the cache at once when a range brings the whole file, as after a new deployment', async () => {
  const caches: (string | undefined)[] = [];
  const troubles: (string | null)[] = [];
  const { url, ranges } = serve('whole', 'good');
  const read = await text(url, {
    range: { offset: 2, length: 3 },
    onTrouble: (t) => troubles.push(t),
    fetch: (u, init) => {
      caches.push(init.cache);
      return fetch(u, init);
    },
  });
  expect(read).toBe('234');
  expect(caches).toEqual([undefined, 'reload']);
  expect(ranges).toEqual(['2-4', '2-4']);
  expect(troubles).toEqual([]);
});

test('takes a whole file that the browser puts together from its parts', async () => {
  // Chromium, once it has loaded all parts of the file and they are out of date.
  const asked: unknown[] = [];
  const answer = (body: string) => async (_: string, init: RequestInit) => {
    asked.push(init.headers ?? null);
    return new Response(asked.length === 1 ? body : TEXT.slice(3), { status: 206 });
  };
  const o = { ...limits, size: TEXT.length, sha256: right };
  expect(new TextDecoder().decode(await fetchBytes('http://localhost/a.tgz', { ...o, fetch: answer(TEXT) }))).toBe(TEXT);
  expect(asked).toEqual([null]);
  // A server that answers so on its own may have sent less.
  asked.length = 0;
  expect(new TextDecoder().decode(await fetchBytes('http://localhost/a.tgz', { ...o, fetch: answer(TEXT.slice(0, 3)) }))).toBe(TEXT);
  expect(asked).toEqual([null, { Range: 'bytes=3-' }]);
  await expect(fetchBytes('http://localhost/a.tgz', { ...limits, fetch: answer(TEXT) })).rejects.toThrow('HTTP 206');
});

test('a slow download goes on, and one waits longer behind others', async () => {
  // One byte every 60 ms: 600 ms in all, four times the silence that ends a try.
  const drip = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: (req) => (req.url.endsWith('/late') ? Bun.sleep(300).then(() => new Response('late')) : new Response(new ReadableStream({
      async start(c) {
        for (const b of TEXT) { c.enqueue(new TextEncoder().encode(b)); await Bun.sleep(60); }
        c.close();
      },
    }))),
  });
  servers.push(drip);
  const never = { retryAfterMs: [] };
  const [slow, late] = await Promise.all([text(`${drip.url}slow`, never), text(`${drip.url}late`, never)]);
  expect([slow, late]).toEqual([TEXT, 'late']);
  expect(await failure(`${drip.url}late`, never)).toMatchObject({ kind: 'silent' });
});

test('the signal ends a download and its pause at once', async () => {
  for (const [answer, retryAfterMs] of [[{ stall: 2 }, [1]], [503, [60_000]]] as const) {
    const stop = new AbortController();
    const running = fetchBytes(serve(answer).url, { ...limits, silentMs: 60_000, retryAfterMs, signal: stop.signal });
    setTimeout(() => stop.abort(new Error('stopped')), 30);
    await expect(running).rejects.toThrow('stopped');
  }
});

test('Patience keeps what has come and waits for the visitor', async () => {
  const told: (Trouble | null)[] = [];
  const net = new Patience((t) => {
    told.push(t);
    if (t?.state === 'stopped') setTimeout(() => net.again(), 5);
  });
  const good = serve('good');
  const bad = serve(503, 503, 'good');
  const o = { ...limits, retryAfterMs: [1] };
  const [a, b] = await Promise.all([net.get(good.url, o), net.get(bad.url, o)]);
  expect([a, b].map((x) => new TextDecoder().decode(x))).toEqual([TEXT, TEXT]);
  expect(good.ranges.length).toBe(1);
  expect(told.map((t) => t?.state ?? null)).toEqual(['again', 'stopped', null]);
  const alone = new Patience(() => {}, undefined, 5);
  expect(new TextDecoder().decode(await alone.get(serve(503, 503, 'good').url, o))).toBe(TEXT);
});
