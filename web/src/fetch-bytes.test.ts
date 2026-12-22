import { afterEach, expect, test } from 'bun:test';
import { fetchBytes } from './fetch-bytes';

const servers: { stop(force: boolean): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop(true);
});

/** Answers with `statuses` in turn, then with the text "0123456789" or the wanted range of it. */
function serve(statuses: number[]) {
  const seen = { requests: 0 };
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      const status = statuses[seen.requests++];
      if (status) return new Response('no', { status });
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range') ?? '');
      return range
        ? new Response('0123456789'.slice(Number(range[1]), Number(range[2]) + 1), { status: 206 })
        : new Response('0123456789');
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/`, seen };
}
const text = async (body: Promise<ArrayBuffer>) => new TextDecoder().decode(await body);
const retryAfterMs = [1, 1];

test('tries again after a passing server error', async () => {
  for (const status of [408, 429, 500, 503]) {
    const { url, seen } = serve([status, status]);
    expect(await text(fetchBytes(url, { retryAfterMs }))).toBe('0123456789');
    expect(seen.requests).toBe(3);
  }
});

test('gives up after three attempts and names the status', async () => {
  const { url, seen } = serve([503, 503, 503]);
  expect(fetchBytes(url, { retryAfterMs })).rejects.toThrow(`HTTP 503 fetching ${url}`);
  await Bun.sleep(100);
  expect(seen.requests).toBe(3);
});

test('a missing file is final', async () => {
  const { url, seen } = serve([404]);
  expect(fetchBytes(url, { retryAfterMs })).rejects.toThrow('HTTP 404');
  await Bun.sleep(100);
  expect(seen.requests).toBe(1);
});

test('reads a range, and refuses a whole file in its place', async () => {
  const range = { offset: 2, length: 3 };
  expect(await text(fetchBytes(serve([503]).url, { range, retryAfterMs }))).toBe('234');
  const { url, seen } = serve([200]);
  expect(fetchBytes(url, { range, retryAfterMs })).rejects.toThrow('HTTP 200');
  await Bun.sleep(100);
  expect(seen.requests).toBe(1);
});

test('tries again after a broken connection', async () => {
  let requests = 0;
  const server = Bun.listen({
    hostname: '127.0.0.1', port: 0,
    socket: {
      data(socket) {
        // The first answer stops in the middle of its body.
        socket.write(`HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\n${requests++ ? 'full' : 'fu'}`);
        socket.end();
      },
    },
  });
  try {
    expect(await text(fetchBytes(`http://127.0.0.1:${server.port}/`, { retryAfterMs }))).toBe('full');
    expect(requests).toBe(2);
  } finally {
    server.stop(true);
  }
});
