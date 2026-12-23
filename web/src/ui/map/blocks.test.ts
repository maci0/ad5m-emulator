// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { blockName, blocksOf, CHIPS, linkedParts, partName, partsOf, peerOf, PICKABLE, registersIn, selectionOf, underFinger } from './blocks';

const glb = Buffer.from(await Bun.file(`${import.meta.dir}/../../scene/model/printer.glb`).arrayBuffer());
const nodes = new Set((JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString()) as { nodes: { name?: string }[] }).nodes.map((n) => n.name));

test('every linked part is in the model', () => {
  expect([...PICKABLE].filter((p) => !nodes.has(p))).toEqual([]);
  expect(linkedParts().filter((p) => partName(p) === p)).toEqual([]);
});

test('a block leads to its part and the part back to the block', () => {
  const emmc = { core: 0, base: 0x04020000 };
  expect(partsOf(emmc)).toEqual(['emmc', 'soc_t113']);
  expect(blocksOf('emmc')).toEqual([emmc]);
  expect(partsOf({ core: 2, base: 0x40000000 })).toEqual(['mcu_tool']);
});

test('a click on a board selects its controller, one on a part its blocks', () => {
  expect(selectionOf('mainboard')).toEqual({ blocks: [], parts: ['mcu_main'], label: 'Motion controller', from: 'scene' });
  expect(selectionOf('emmc').blocks).toEqual([{ core: 0, base: 0x04020000 }]);
});

test('both ends of a serial link know each other', () => {
  for (const base of [0x02500400, 0x02501400]) {
    const other = peerOf({ core: 0, base })!;
    expect(peerOf(other)).toEqual({ core: 0, base });
  }
  expect(CHIPS.map((c) => c.core)).toEqual([0, 1, 2]);
});

test('names and registers are found by address for either backend', () => {
  const usart = { base: 0x40013800, size: 0x400, core: 1, stub: false };
  expect(blockName({ ...usart, name: 'n32g455-usart' })).toBe('USART1');
  expect(blockName({ ...usart, name: 'MB_USART1' })).toBe('USART1');
  expect(blockName({ name: 'smhc0', base: 0x04020000, size: 0x1000, core: 0, stub: false })).toBe('SMHC0');
  for (const [name, text] of [['MB_TIM2_7', 'TIM2-7'], ['EB_GPIOA_G', 'GPIOA-G'], ['R_CCU', 'R CCU']] as const) expect(blockName({ ...usart, base: 0x40000001, name })).toBe(text);
  const r = registersIn(1, 0x40013800, 0x40013808);
  expect(r).toEqual([{ addr: 0x40013800, name: 'STS' }, { addr: 0x40013804, name: 'DAT' }]);
});

test('a finger means the nearest part, not the board behind it', () => {
  const board = (chip: number, edge = 100) => (dx: number, dy: number) => (Math.hypot(dx - chip, dy) < 6 ? 'emmc' : Math.abs(dx) < edge ? 'mainboard' : null);
  expect(underFinger(board(0))).toBe('emmc');
  expect(underFinger(board(12))).toBe('emmc');
  expect(underFinger(board(-20))).toBe('emmc');
  expect(underFinger(board(40))).toBe('mainboard');
  expect(underFinger(() => null)).toBeNull();
});
