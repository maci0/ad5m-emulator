import { describe, expect, test } from 'bun:test';
import { lookupRegister } from './regs';
import type { RegisterFile } from './regs';
import regsN32 from './regs-n32g455.json';
import regsT113 from './regs-t113.json';

/** Endings and infixes of bit-field, limit and pixel-format constants. */
const VALUE_NAME = /(?:_SHIFT|_WIDTH|_BIT|_MASK|_NORMAL|_NR)$|FMT_|_MAX_/;

/** Real registers whose header name looks like a constant. */
const REAL_REGISTERS = new Set([
  'SDXC_REG_WIDTH', // sunxi-mmc.h: "SMC Bus Width Register"
]);

const REQUIRED: Record<string, string[]> = {
  T113: ['PIO', 'PWM', 'CCU', 'IOMMU', 'TIMER', 'WDT', 'UART', 'TWI', 'DMAC', 'GICD', 'GICC', 'SMHC', 'DE2', 'TCON'],
  N32G455: ['RCC', 'AFIO', 'EXTI', 'GPIO', 'USART', 'SPI', 'TIM', 'ADC', 'DMA'],
};

describe.each([['T113', regsT113 as RegisterFile], ['N32G455', regsN32 as RegisterFile]])('%s register table', (chip, file) => {
  const entries = Object.entries(file.regions).flatMap(([block, regs]) =>
    Object.entries(regs).map(([off, name]) => ({ block, off: Number(off), name })));

  test('has every required block, none empty, each with a source', () => {
    for (const block of REQUIRED[chip]!) expect(Object.keys(file.regions)).toContain(block);
    for (const [block, regs] of Object.entries(file.regions)) {
      expect(Object.keys(regs).length, block).toBeGreaterThan(0);
      expect(file.sources[block], block).toBeTruthy();
    }
  });

  test('names no bit-field, limit or pixel-format constant', () => {
    const bad = entries.filter((e) => VALUE_NAME.test(e.name) && !REAL_REGISTERS.has(e.name));
    expect(bad.map((e) => `${e.block}.${e.name}`)).toEqual([]);
  });

  test('offsets are aligned to the 32-bit register stride', () => {
    const bad = entries.filter((e) => !Number.isInteger(e.off) || e.off % 4 !== 0);
    expect(bad.map((e) => `${e.block}.${e.name}@${e.off}`)).toEqual([]);
  });

  test('offsets lie inside every window of the block', () => {
    const bad = entries.filter((e) => {
      const windows = (file.windows ?? []).filter((w) => w.block === e.block);
      return windows.length === 0 || windows.some((w) => e.off < 0 || e.off + 4 > w.size);
    });
    expect(bad.map((e) => `${e.block}.${e.name}@${e.off}`)).toEqual([]);
  });

  test('windows do not overlap', () => {
    const sorted = [...file.windows].sort((a, b) => a.base - b.base);
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i]!.base).toBeGreaterThanOrEqual(sorted[i - 1]!.base + sorted[i - 1]!.size);
    }
  });
});

describe('lookupRegister', () => {
  test.each([
    [0, 0x02502c0c, 'I2C_CNTR'],
    [0, 0x03002148, 'DMA_CHAN1_LLI_ADDR'],
    [0, 0x05461040, 'tcon0_ctl'],
    [0, 0x05100000, 'disp0.glb_ctl'],
    [0, 0x020500b8, 'WDT_MODE'],
    [1, 0x40010c08, 'GPIOB_PID'],
    [2, 0x40013008, 'SPI1_STS'],
    [1, 0x40012c44, 'TIM1_BKDT'],
    [2, 0x40020008, 'DMA1_DMA_Channel[0].CHCFG'],
  ])('core %i address %i is %s', (core, addr, name) => {
    expect(lookupRegister(core, addr)?.name).toBe(name);
  });

  test('gives no name for unknown offsets, memory and other chips', () => {
    expect(lookupRegister(0, 0x05000000)?.name).toBeNull();
    expect(lookupRegister(1, 0x08000000)).toBeNull();
    expect(lookupRegister(1, 0x02000010)).toBeNull();
  });
});
