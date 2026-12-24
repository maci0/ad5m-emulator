// The camera's side of QMP, against a stand-in for QEMU.
// SPDX-License-Identifier: GPL-2.0-or-later
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChamberCamera } from './camera.ts';

const dir = mkdtempSync(join(tmpdir(), 'ad5m-camera-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Ask { execute: string; id?: number; arguments?: { path: string; property: string; value?: string } }

test('asks until a picture is wanted, hands one over and tells a refusal', async () => {
  let asked = 0;
  let sock: Socket | null = null;
  const path = join(dir, 'qmp');
  const qemu = createServer((s) => {
    sock = s;
    s.write('{"QMP":{}}\n');
    let text = '';
    s.on('data', (d) => {
      text += d.toString();
      const lines = text.split('\n');
      text = lines.pop()!;
      for (const line of lines) {
        const { execute, id, arguments: a } = JSON.parse(line) as Ask;
        const answer = (value: object) => s.write(`${JSON.stringify({ ...value, id })}\n`);
        if (execute === 'qmp_capabilities') s.write('{"return":{}}\n{"event":"RESUME"}\n');
        else if (a?.path !== '/machine/usb-camera') answer({ error: { desc: 'no such object' } });
        else if (execute === 'qom-get' && a.property === 'wanted') answer({ return: ++asked >= 3 });
        else if (a.property === 'frame' && readFileSync(a.value!, 'latin1') === 'picture') answer({ return: {} });
        else answer({ error: { desc: 'not a JPEG file' } });
      }
    });
  });
  await new Promise<void>((done) => qemu.listen(path, done));
  const camera = new ChamberCamera(path, join(dir, 'camera.jpg'));
  try {
    expect(await camera.wanted(0)).toBe(false);
    expect(await camera.wanted(5000)).toBe(true);
    expect(asked).toBe(3);
    await camera.put(Buffer.from('picture'));
    await expect(camera.put(Buffer.from('other'))).rejects.toThrow('not a JPEG file');
    // Two pages at once. The stand-in reads the file when it is asked.
    const both = await Promise.allSettled([camera.put(Buffer.from('picture')), camera.put(Buffer.from('other'))]);
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(camera.ended).toBe(false);
    const late = camera.wanted(5000);
    sock!.destroy();
    asked = -1000;
    await late.catch(() => {});
    await expect(camera.wanted(0)).rejects.toThrow();
    expect(camera.ended).toBe(true);
  } finally {
    camera.close();
    qemu.close();
  }
}, 60_000);
