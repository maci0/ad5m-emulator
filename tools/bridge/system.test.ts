// What differs by system, as far as it can be seen in one of them.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AD5M_TWIN_MAGIC } from './layout.ts';
import { startMachine } from './machine.ts';
import { until } from './roundtrip.ts';
import { ByQmp, isListed, ownDisk, tiedQemu } from './system.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ad5m-system-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const listen = (path: string, said: string[], end: () => void = () => {}): Promise<Server> => new Promise((done) => {
  const server = createServer((s) => {
    s.write('{"QMP": {}}\n');
    let text = '';
    s.on('data', (d) => {
      text += d;
      const lines = text.split('\n');
      text = lines.pop()!;
      for (const line of lines) {
        said.push((JSON.parse(line) as { execute: string }).execute);
        if (said.at(-1) === 'quit') end();
      }
    });
  }).listen(path, () => done(server));
});

test('over the control socket the machine stops, goes on and ends, in this order', async () => {
  const said: string[] = [];
  const server = await listen(join(dir, 'control'), said);
  const control = new ByQmp(join(dir, 'control'));
  control.pause(true);
  control.pause(false);
  control.end();
  await until('the commands', () => said.length === 4);
  expect(said).toEqual(['qmp_capabilities', 'stop', 'cont', 'quit']);
  server.close();
});

test('a machine with a control socket ends by "quit", not by a signal', async () => {
  const image = Buffer.alloc(200 * 1024);
  image.write('eGON.BT0', 128 * 1024 + 4, 'latin1');
  writeFileSync(join(dir, 'image'), image);
  writeFileSync(join(dir, 'qemu-img'), '#!/bin/sh\nfor a; do case $a in *.qcow2) : > "$a"; esac; done\n', { mode: 0o755 });
  // Ends with 0 by itself when the file is there. A signal would leave another status.
  writeFileSync(join(dir, 'qemu-system-arm'), `#!/bin/sh
cd '${dir}'; : > qmp; : > console; twin=\${2#*twin=}; printf '\\${[...new Uint8Array(new Uint32Array([AD5M_TWIN_MAGIC]).buffer)].map((b) => b.toString(8).padStart(3, '0')).join('\\')}' > "\${twin%%,*}"
while ! [ -e ended ]; do sleep 0.05; done
`, { mode: 0o755 });
  const said: string[] = [];
  // startMachine removes an old socket first, so this one comes after its start.
  const started = startMachine({ image: join(dir, 'image'), dir, qemu: join(dir, 'qemu-system-arm'), boot: 'flash', iap: '', icount: 'off', controlSocket: true });
  await until('the start', () => isListed(join(dir, 'qmp')));
  const server = await listen(join(dir, 'control'), said, () => writeFileSync(join(dir, 'ended'), ''));
  const machine = await started;
  await machine.stop();
  expect([said, machine.qemu.exitCode, machine.qemu.signalCode]).toEqual([['qmp_capabilities', 'quit'], 0, null]);
  server.close();
}, 60_000);

test('only Linux needs other programs around QEMU', () => {
  expect(ownDisk('disk', ['qemu'], 'windows')).toEqual(['qemu']);
  expect(ownDisk('disk', ['qemu'], 'linux')[0]).toBe('flock');
  expect(tiedQemu(['qemu'], 'macos')).toEqual(['qemu', '-run-with', 'exit-with-parent=on']);
  expect(isListed(join(dir, 'none', 'x'))).toBe(false);
});
