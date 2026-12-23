import { expect, test } from 'bun:test';
import { FastStart, STAGE_KLIPPER } from './fast-start';

const S = 1_000_000_000n;

test('a start ends 5 virtual seconds after the controllers are configured', () => {
  const start = new FastStart();
  expect(start.over(0, 1000n * S)).toBe(false);
  expect(start.over(STAGE_KLIPPER, 1031n * S)).toBe(false);
  expect(start.over(STAGE_KLIPPER, 1035n * S)).toBe(false);
  expect(start.over(STAGE_KLIPPER, 1036n * S)).toBe(true);
});

test('a printer that waits for its visitor gets its normal clock back after two virtual minutes', () => {
  const start = new FastStart();
  expect(start.over(4, 1000n * S)).toBe(false);
  expect(start.over(4, 1119n * S)).toBe(false);
  expect(start.over(4, 1120n * S)).toBe(true);
});

test('controllers configured just before the limit do not extend it', () => {
  const start = new FastStart();
  start.over(4, 0n);
  expect(start.over(STAGE_KLIPPER, 118n * S)).toBe(false);
  expect(start.over(STAGE_KLIPPER, 120n * S)).toBe(true);
});

test('after a restart the stage of the run before does not end the start', () => {
  const start = new FastStart();
  expect(start.over(STAGE_KLIPPER, 200n * S)).toBe(false);
  expect(start.over(0, 201n * S)).toBe(false);
  expect(start.over(4, 230n * S)).toBe(false);
  expect(start.over(STAGE_KLIPPER, 240n * S)).toBe(false);
  expect(start.over(STAGE_KLIPPER, 245n * S)).toBe(true);
});
