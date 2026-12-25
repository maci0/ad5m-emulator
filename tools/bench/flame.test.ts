import { expect, test } from 'bun:test';
import { flameSvg, readFolded } from './flame.ts';

test('counts add up along a stack, and blocks of a guest CPU are one frame', () => {
  const root = readFolded('main;tb_ff_1cfcb0_20_12;find 3\nmain;tb_ff_1d0000_20_1 1\nmain;tb_ff_81058e8_10_4 6\n');
  const main = root.children.get('main')!;
  expect([root.count, main.count, main.self]).toEqual([10, 10, 0]);
  expect(main.children.get('blocks of the A7 cores')).toMatchObject({ count: 4, self: 1 });
  expect(main.children.get('blocks of the controllers')).toMatchObject({ count: 6, self: 6 });
});

test('a line that is no stack is named, and so is an empty file', () => {
  expect(() => readFolded('main 1\nmain;x\n')).toThrow('line 2');
  expect(() => readFolded('')).toThrow('no stacks');
});

test('widths are shares, names are text, and a change of the share has a colour', () => {
  const base = readFolded('a;b 5\na;c 5\n');
  const svg = flameSvg(readFolded('a;b 9\na;<c> 1\n'), 'T & U', base);
  expect(svg).toContain('T &amp; U');
  expect(svg).toContain('&lt;c&gt;: 10.0 %, itself 10.0 %, 1 samples, +10.0 points');
  expect(svg).toContain('b: 90.0 %, itself 90.0 %, 9 samples, +40.0 points</title><rect x="0.0" y="64" width="1259.5"');
  expect(svg).toContain('fill="hsl(8 75% 55%)"');
  expect(svg).not.toContain('<c>');
});
