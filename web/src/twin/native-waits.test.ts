// Why a native machine stands still, against a stand-in for the bridge.
// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { NativeTwinBackend } from './native-backend';

test('knows why the machine waits, also while the page is paused, until it goes on or the connection ends', async () => {
  let send = (_: string) => {};
  let drop = () => {};
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response(null, { status: 426 })),
    websocket: {
      message() {},
      open(ws) {
        drop = () => ws.close();
        send = (why) => {
          const text = new TextEncoder().encode(why);
          const frame = new Uint8Array(8 + text.length);
          frame.set([1, 10]);
          new DataView(frame.buffer).setUint32(4, text.length, true);
          frame.set(text, 8);
          ws.sendBinary(frame);
        };
      },
    },
  });
  const twin = new NativeTwinBackend(`ws://127.0.0.1:${server.port}/`);
  const becomes = async (why: string | null) => {
    for (let i = 0; i < 400 && twin.waits() !== why; i++) await Bun.sleep(5);
    expect(twin.waits()).toBe(why);
  };
  await twin.start();
  // A bridge that never says it, as older ones.
  expect(twin.waits()).toBeNull();
  send('No space.');
  await becomes('No space.');
  twin.pause();
  send('');
  await becomes(null);
  twin.resume();
  send('No space.');
  await becomes('No space.');
  drop();
  await becomes(null);
  twin.dispose();
});
