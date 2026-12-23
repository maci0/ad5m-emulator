// The pictures of the chamber camera for a native machine, against a stand-in
// for the bridge.
// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, spyOn, test } from 'bun:test';
import { NativeTwinBackend } from './native-backend';

test('a picture is made only when the camera wants one', async () => {
  const got: string[] = [];
  const answers = [false, true, true];
  let questions = 0;
  let made = 0;
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req, srv) {
      if (new URL(req.url).pathname !== '/camera') return srv.upgrade(req) ? undefined : new Response(null, { status: 426 });
      if (req.method === 'PUT') {
        got.push(await req.text());
        return new Response(null, { status: 204 });
      }
      questions++;
      if (answers.length === 0) return new Response('no camera', { status: 404 });
      return Response.json({ wanted: answers.shift() });
    },
    websocket: { message() {} },
  });
  const twin = new NativeTwinBackend(`ws://127.0.0.1:${server.port}/`, true, true, async () => new TextEncoder().encode(`picture ${++made}`));
  await twin.start();
  for (const end = performance.now() + 5000; questions < 4 && performance.now() < end;) await Bun.sleep(5);
  await Bun.sleep(50);
  expect(got).toEqual(['picture 1', 'picture 2']);
  // A bridge without a camera is not asked again.
  expect(questions).toBe(4);
  twin.dispose();
});

test('one that fails is tried again, and none after the end', async () => {
  const warned = spyOn(console, 'warn').mockImplementation(() => {});
  let questions = 0;
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req, srv) {
      if (new URL(req.url).pathname !== '/camera') return srv.upgrade(req) ? undefined : new Response(null, { status: 426 });
      questions++;
      return Response.json({ wanted: true });
    },
    websocket: { message() {} },
  });
  const twin = new NativeTwinBackend(`ws://127.0.0.1:${server.port}/`, true, true, async () => { throw new Error('no picture'); });
  await twin.start();
  for (const end = performance.now() + 5000; questions < 2 && performance.now() < end;) await Bun.sleep(5);
  expect(questions).toBe(2);
  twin.dispose();
  const then = questions;
  await Bun.sleep(100);
  expect(questions).toBe(then);
  warned.mockRestore();
});
