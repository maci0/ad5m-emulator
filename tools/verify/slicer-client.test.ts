// The client against a stand-in for the printer.
// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { type AddressInfo, createServer } from 'node:net';
import { printerName, talk } from './slicer-client.ts';

test('a name becomes what OrcaSlicer makes of it', () => {
  expect(printerName('/x/a b (ä)?.gcode', false)).toBe('a_b______.gcode');
  expect(printerName('/x/a b (ä)?.gcode', true)).toBe('a b (ä)_.gcode');
});

test('commands wait for a line "ok", data follows the last one as it is', async () => {
  const got: string[] = [];
  const printer = createServer((s) => s.on('data', (d) => {
    got.push(d.toString());
    if (got.length === 1) s.write('CMD M601 Received.\r\nnot ok\r\n');
    if (got.length === 1) setTimeout(() => s.write('o'), 20);
    if (got.length === 1) setTimeout(() => s.write('k\r\n'), 40);
    if (got.length === 2) s.write('ok\r\n');
  }));
  await new Promise<void>((done) => printer.listen(0, '127.0.0.1', done));
  try {
    const data = new Uint8Array(10_000).fill(65);
    const said = await talk('127.0.0.1', (printer.address() as AddressInfo).port, ['~M601 S1\r\n', '~M28 10000 0:/user/a.gcode'], data);
    expect(said).toBe('CMD M601 Received.\r\nnot ok\r\nok\r\nok\r\n');
    for (const end = Date.now() + 30_000; got.join('').length < 10_000 + 39 && Date.now() < end;) await Bun.sleep(5);
    expect(got.slice(0, 2)).toEqual(['~M601 S1\r\n\n', '~M28 10000 0:/user/a.gcode\n']);
    expect(got.slice(2).join('')).toBe('A'.repeat(10_000));
  } finally {
    printer.close();
  }
});
