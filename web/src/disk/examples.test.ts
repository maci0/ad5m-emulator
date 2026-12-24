// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { EXAMPLES, type Example, loadExample, packedOf } from './examples';

const example = EXAMPLES[0] as Example;
const fromDisk = async (url: string) => new Response(await Bun.file(fileURLToPath(url)).arrayBuffer());

test('an example comes unpacked and with today as its date', async () => {
  const asked: string[] = [];
  const before = Date.now();
  const file = await loadExample(example, { fetch: (url) => { asked.push(url); return fromDisk(url); } });
  expect(asked).toEqual([packedOf(example)]);
  expect([file.name, file.data.size]).toEqual(['Snowflake-example.gcode', example.bytes]);
  expect((await file.data.slice(0, 11).text())).toBe('; Snowflake');
  expect(file.modified?.getTime()).toBeGreaterThanOrEqual(before);
});

test('another file than the listed one is refused', async () => {
  const wrong = { ...example, sha256: '0'.repeat(64) };
  expect(loadExample(wrong, { fetch: fromDisk, retryAfterMs: [] })).rejects.toThrow('Snowflake');
});
