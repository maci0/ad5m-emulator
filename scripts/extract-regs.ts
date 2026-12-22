#!/usr/bin/env bun
/**
 * Extract register name tables for the MMIO trace and the memory map.
 *
 * T113-S3: SoC vendor headers and drivers of the BSP kernel (Linux 5.4.61).
 * N32G455: CMSIS device header of the N32G45x SDK, at a pinned commit.
 *
 * Every register comes from an explicit list of header symbols or from the
 * members of one named register struct. A symbol that is missing, that is
 * not a constant, or that falls outside its block stops the script.
 *
 * Usage:
 *   AD5M_BSP_KERNEL=<tina-bsp-kernel tree> \
 *   AD5M_N32_SDK=<git clone of NSING-Community/N32G45x-SDK> \
 *   bun scripts/extract-regs.ts
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RegisterFile, RegisterWindow } from '../web/src/panels/regs';

const N32_COMMIT = '6e6de862c0dde218eddec9e4c5393e2135d946f7';
const N32_HEADER = 'firmware/CMSIS/device/n32g45x.h';

/** Kconfig symbols that are set for this SoC. */
const DEFINED = new Set(['CONFIG_ARCH_SUN8IW20']);

function requireEnv(name: string, what: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Point it at ${what}.`);
  if (!existsSync(value)) throw new Error(`${name}: ${value} does not exist.`);
  return value;
}

/* C constant expressions */

type Lookup = (name: string) => number;

/** Evaluate a C integer expression with + - * / << >> | & || && ! ( ). */
function evalC(expr: string, lookup: Lookup): number {
  const tokens = expr.match(/0[xX][0-9a-fA-F]+|\d+|[A-Za-z_]\w*|<<|>>|\|\||&&|[-+*/()|&!]/g) ?? [];
  if (tokens.join('') !== expr.replace(/\s+/g, '').replace(/(0[xX][0-9a-fA-F]+|\b\d+)[uUlL]+/g, '$1')) {
    throw new Error(`Not a constant expression: ${expr}`);
  }
  const levels = [['||'], ['&&'], ['|'], ['&'], ['<<', '>>'], ['+', '-'], ['*', '/']];
  let pos = 0;
  const unary = (): number => {
    const t = tokens[pos++];
    if (t === undefined) throw new Error(`Truncated expression: ${expr}`);
    if (t === '!') return unary() ? 0 : 1;
    if (t === '(') {
      const v = binary(0);
      if (tokens[pos++] !== ')') throw new Error(`Missing ) in ${expr}`);
      return v;
    }
    if (/^\d/.test(t)) return Number(t);
    if (/^\w/.test(t)) return lookup(t);
    throw new Error(`Unexpected ${t} in ${expr}`);
  };
  const binary = (level: number): number => {
    const ops = levels[level];
    if (!ops) return unary();
    let a = binary(level + 1);
    while (ops.includes(tokens[pos] ?? '')) {
      const op = tokens[pos++];
      const b = binary(level + 1);
      if (op === '||') a = a || b ? 1 : 0;
      else if (op === '&&') a = a && b ? 1 : 0;
      else if (op === '|') a = (a | b) >>> 0;
      else if (op === '&') a = (a & b) >>> 0;
      else if (op === '<<') a = a * 2 ** b;
      else if (op === '>>') a = Math.floor(a / 2 ** b);
      else if (op === '+') a += b;
      else if (op === '-') a -= b;
      else if (op === '*') a *= b;
      else a = Math.trunc(a / b);
    }
    return a;
  };
  const v = binary(0);
  if (pos !== tokens.length) throw new Error(`Trailing tokens in ${expr}`);
  return v;
}

/* Source files */

interface Macro {
  params: string[] | null;
  body: string;
}

interface Member {
  offset: number;
  width: number;
  name: string;
}

class Source {
  /** Text after comment removal and conditional compilation. */
  readonly text: string;
  private readonly macros = new Map<string, Macro>();

  constructor(readonly label: string, raw: string) {
    const clean = raw
      .replace(/\/\*[\s\S]*?\*\//g, (c) => ' ' + '\n'.repeat(c.split('\n').length - 1))
      .replace(/\/\/.*$/gm, '')
      .replace(/\\\r?\n/g, ' ');
    const kept: string[] = [];
    const stack: { active: boolean; taken: boolean }[] = [];
    const active = () => stack.every((s) => s.active);
    for (const line of clean.split(/\r?\n/)) {
      const m = /^\s*#\s*(\w+)\s*(.*)$/.exec(line);
      const word = m?.[1] ?? '';
      const rest = (m?.[2] ?? '').trim();
      if (word === 'if' || word === 'ifdef' || word === 'ifndef') {
        const yes = active() && this.condition(word, rest);
        stack.push({ active: yes, taken: yes });
      } else if (word === 'elif' || word === 'else') {
        const top = stack.pop();
        if (!top) throw new Error(`${label}: #${word} without #if`);
        const yes = active() && !top.taken && (word === 'else' || this.condition('if', rest));
        stack.push({ active: yes, taken: top.taken || yes });
      } else if (word === 'endif') {
        stack.pop();
      } else if (active()) {
        const d = word === 'define' ? /^(\w+)(?:\(([^)]*)\))?\s*(.*)$/.exec(rest) : null;
        if (d) {
          const params = d[2] === undefined ? null : d[2].split(',').map((p) => p.trim());
          this.macros.set(d[1]!, { params, body: d[3]!.trim() });
        }
        kept.push(line);
      }
    }
    this.text = kept.join('\n');
  }

  private condition(word: string, rest: string): boolean {
    const has = (n: string) => DEFINED.has(n) || this.macros.has(n);
    if (word === 'ifdef') return has(rest);
    if (word === 'ifndef') return !has(rest);
    const expr = rest.replace(/(?:defined|IS_ENABLED)\s*(?:\(\s*(\w+)\s*\)|(\w+))/g,
      (_, a: string | undefined, b: string | undefined) => (has(a ?? b ?? '') ? '1' : '0'));
    return evalC(expr, (n) => (this.macros.has(n) ? this.value(n) : 0)) !== 0;
  }

  /** Value of an object-like macro, or of a function-like one with args. */
  value(name: string, ...args: number[]): number {
    const macro = this.macros.get(name);
    if (!macro) throw new Error(`${this.label}: symbol ${name} not found`);
    const params = macro.params ?? [];
    if (params.length !== args.length) {
      throw new Error(`${this.label}: ${name} takes ${params.length} argument(s)`);
    }
    const body = macro.body.replace(/\(\s*uint32_t\s*\)/g, '');
    return evalC(body, (n) => {
      const i = params.indexOf(n);
      return i >= 0 ? args[i]! : this.value(n);
    });
  }

  /** First capture group of a pattern that must match exactly once. */
  match(re: RegExp): string {
    const all = [...this.text.matchAll(new RegExp(re.source, 'g'))];
    if (all.length !== 1) throw new Error(`${this.label}: ${re} matched ${all.length} times`);
    return all[0]![1]!;
  }

  private structBody(name: string): string {
    const tagged = new RegExp(`struct\\s+${name}\\s*\\{([^{}]*)\\}\\s*;`).exec(this.text);
    const typedef = new RegExp(`typedef\\s+struct\\s*\\{([^{}]*)\\}\\s*${name}\\s*;`).exec(this.text);
    const body = tagged?.[1] ?? typedef?.[1];
    if (body === undefined) throw new Error(`${this.label}: struct ${name} not found`);
    return body;
  }

  private typeOf(type: string): { size: number; align: number; members: Member[] | null } {
    const size = { u32: 4, uint32_t: 4, 'unsigned int': 4, u16: 2, uint16_t: 2, u8: 1, uint8_t: 1 }[type];
    if (size !== undefined) return { size, align: size, members: null };
    const union = /^union\s+(\w+)$/.exec(type);
    if (union) {
      // Register unions hold one 32-bit word and its bit fields.
      if (!new RegExp(`union\\s+${union[1]}\\s*\\{\\s*(?:u32|unsigned int)\\s+dwval;`).test(this.text)) {
        throw new Error(`${this.label}: union ${union[1]} is not a 32-bit register`);
      }
      return { size: 4, align: 4, members: null };
    }
    const nested = this.struct(type.replace(/^struct\s+/, ''));
    return { size: nested.size, align: 4, members: nested.members };
  }

  /** Lay out a register struct. Padding members are left out. */
  struct(name: string): { size: number; members: Member[] } {
    const members: Member[] = [];
    let offset = 0;
    for (const decl of this.structBody(name).split(';')) {
      const line = decl.replace(/\b(?:__IO|__I|__O|volatile)\b/g, '').replace(/\s+/g, ' ').trim();
      if (!line) continue;
      const m = /^((?:struct |union )?\w+(?: int)?) (\w+)(?: ?\[(\d+)\])?$/.exec(line);
      if (!m) throw new Error(`${this.label}: cannot parse "${line}" in ${name}`);
      const type = this.typeOf(m[1]!);
      const count = m[3] ? Number(m[3]) : 1;
      offset = Math.ceil(offset / type.align) * type.align;
      const padding = /^(?:RESERVED\w*|r\d+)$/.test(m[2]!) || m[1] === 'union tcon_reservd_reg_t';
      for (let i = 0; i < count && !padding; i++) {
        const label = m[3] ? `${m[2]}[${i}]` : m[2]!;
        const at = offset + i * type.size;
        if (type.members) {
          for (const s of type.members) {
            members.push({ offset: at + s.offset, width: s.width, name: `${label}.${s.name}` });
          }
        } else {
          members.push({ offset: at, width: type.size, name: label });
        }
      }
      offset += type.size * count;
    }
    if (members.length === 0) throw new Error(`${this.label}: struct ${name} has no registers`);
    return { size: offset, members };
  }
}

/* Tables */

class Table {
  readonly out: RegisterFile = { sources: {}, regions: {}, windows: [] };

  block(name: string, source: string, windows: Omit<RegisterWindow, 'block'>[]): Block {
    if (this.out.regions[name]) throw new Error(`Block ${name} defined twice`);
    const regs = new Map<number, string>();
    this.out.sources[name] = source;
    this.out.windows.push(...windows.map((w) => ({ block: name, ...w })));
    const size = Math.min(...windows.map((w) => w.size));
    return new Block(name, size, regs, () => {
      this.out.regions[name] = Object.fromEntries(
        [...regs].sort((a, b) => a[0] - b[0])
          .map(([off, reg]) => ['0x' + off.toString(16).toUpperCase().padStart(3, '0'), reg]),
      );
    });
  }
}

class Block {
  constructor(
    private readonly name: string,
    private readonly size: number,
    private readonly regs: Map<number, string>,
    private readonly commit: () => void,
  ) {}

  add(offset: number, reg: string, width = 4): this {
    if (offset % width !== 0 || offset < 0 || offset + width > this.size) {
      throw new Error(`${this.name}.${reg}: offset 0x${offset.toString(16)} is misaligned or outside the block`);
    }
    if (this.regs.has(offset)) {
      throw new Error(`${this.name}: ${reg} and ${this.regs.get(offset)} share 0x${offset.toString(16)}`);
    }
    this.regs.set(offset, reg);
    this.commit();
    return this;
  }

  symbols(src: Source, names: string[]): this {
    for (const n of names) this.add(src.value(n), n);
    return this;
  }

  struct(src: Source, name: string, base = 0, prefix = ''): this {
    for (const m of src.struct(name).members) this.add(base + m.offset, prefix + m.name, m.width);
    return this;
  }
}

function range(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i);
}

function buildT113(bsp: string): RegisterFile {
  const table = new Table();
  const load = (path: string) => {
    const full = join(bsp, path);
    if (!existsSync(full)) throw new Error(`Missing in AD5M_BSP_KERNEL: ${path}`);
    return new Source(path, readFileSync(full, 'utf8'));
  };
  const cite = (what: string) => `tina-bsp-kernel/${what}`;

  // PIO: offsets are computed by sunxi_{mux,data,dlevel,pull}_reg().
  const pioH = load('drivers/pinctrl/sunxi/pinctrl-sunxi.h');
  const pioC = load('drivers/pinctrl/sunxi/pinctrl-sunxi.c');
  const pio20 = load('drivers/pinctrl/sunxi/pinctrl-sun8iw20.c');
  if (pio20.match(/\.hw_type\s*=\s*(\w+)/) !== 'SUNXI_PCTL_HW_TYPE_1') throw new Error('Unexpected PIO type');
  const hw = pioC.match(/sunxi_pinctrl_hw_info\[SUNXI_PCTL_HW_TYPE_CNT\] = \{\s*\{[^}]*\},\s*\{([^}]*)\}/);
  const hwField = (f: string) => Number(new RegExp(`\\.${f}\\s*=\\s*(\\w+)`).exec(hw)?.[1] ?? NaN);
  const stride = hwField('bank_mem_size');
  const pio = table.block('PIO',
    cite('drivers/pinctrl/sunxi/pinctrl-sunxi.{h,c}, SUNXI_PCTL_HW_TYPE_1; banks from pinctrl-sun8iw20.c'),
    [{ base: 0x02000000, size: 0x500 }]);
  const pins = pioH.value('PINS_PER_BANK');
  const banks = [...new Set([...pio20.text.matchAll(/SUNXI_PINCTRL_PIN\(([A-Z]),/g)].map((m) => m[1]!))];
  const irqBanks = [...pio20.match(/sun8iw20_irq_bank_map\[\] = \{([^}]*)\}/)
    .matchAll(/SUNXI_BANK_OFFSET\('([A-Z])', 'A'\)/g)].map((m) => m[1]!);
  const bankNo = (b: string) => b.charCodeAt(0) - 65;
  for (const b of banks) {
    const base = bankNo(b) * stride;
    range(pins / pioH.value('MUX_PINS_PER_REG'))
      .forEach((i) => pio.add(base + pioH.value('MUX_REGS_OFFSET') + i * 4, `P${b}_CFG${i}`));
    pio.add(base + pioH.value('DATA_REGS_OFFSET'), `P${b}_DAT`);
    range(pins / hwField('dlevel_pins_per_reg'))
      .forEach((i) => pio.add(base + pioH.value('DLEVEL_REGS_OFFSET') + i * 4, `P${b}_DRV${i}`));
    range(pins / pioH.value('PULL_PINS_PER_REG'))
      .forEach((i) => pio.add(base + hwField('pull_regs_offset') + i * 4, `P${b}_PULL${i}`));
  }
  for (const b of irqBanks) {
    const base = bankNo(b) * pioH.value('IRQ_MEM_SIZE');
    range(pioH.value('IRQ_PER_BANK') / pioH.value('IRQ_CFG_IRQ_PER_REG'))
      .forEach((i) => pio.add(base + pioH.value('IRQ_CFG_REG') + i * 4, `P${b}_IRQ_CFG${i}`));
    pio.add(base + pioH.value('IRQ_CTRL_REG'), `P${b}_IRQ_CTRL`);
    pio.add(base + pioH.value('IRQ_STATUS_REG'), `P${b}_IRQ_STATUS`);
    pio.add(base + pioH.value('IRQ_DEBOUNCE_REG'), `P${b}_IRQ_DEBOUNCE`);
  }
  pio.symbols(pioH, ['PIO_POW_MOD_SEL_REG', 'PIO_POW_MOD_CTL_REG', 'PIO_POW_CTL_REG']);

  // PWM: 8 channels (pwm-number in the stock DTS), stride 0x20 in the driver.
  const pwmH = load('drivers/pwm/pwm-sunxi-enhance.h');
  const pwm = table.block('PWM',
    cite('drivers/pwm/pwm-sunxi-enhance.h; channel stride 0x20 from pwm-sunxi-enhance.c, 8 channels from the stock DTS'),
    [{ base: 0x02000c00, size: 0x400 }]);
  pwm.symbols(pwmH, [
    'PWM_PIER', 'PWM_PISR', 'PWM_CIER', 'PWM_CISR', 'PWM_PCCR01', 'PWM_PCCR23', 'PWM_PCCR45', 'PWM_PCCR67',
    'PWM_PDZCR01', 'PWM_PDZCR23', 'PWM_PDZCR45', 'PWM_PDZCR67', 'PWM_PER', 'PWM_CER',
  ]);
  for (const ch of range(8)) {
    for (const reg of ['PCR', 'PPR', 'PCNTR', 'CCR', 'CRLR', 'CFLR']) {
      pwm.add(pwmH.value(`PWM_${reg}_BASE`) + ch * 0x20, `PWM_${reg}${ch}`);
    }
  }

  // CCU: PLL symbols are header names. The other registers have no symbol in
  // the driver, so each is found by the clock that uses it and named here.
  const ccuC = load('drivers/clk/sunxi-ng/ccu-sun8iw20.c');
  const ccu = table.block('CCU',
    cite('drivers/clk/sunxi-ng/ccu-sun8iw20.c; offsets from the clock definitions, *_CLK and *_GATE_RST labels are descriptive'),
    [{ base: 0x02001000, size: 0x1000 }]);
  ccu.symbols(ccuC, [
    'SUN8IW20_PLL_CPUX_REG', 'SUN8IW20_PLL_DDR0_REG', 'SUN8IW20_PLL_PERIPH0_REG', 'SUN8IW20_PLL_VIDEO0_REG',
    'SUN8IW20_PLL_VIDEO1_REG', 'SUN8IW20_PLL_VE_REG', 'SUN8IW20_PLL_AUDIO0_REG', 'SUN8IW20_PLL_AUDIO1_REG',
    'SUN8IW20_USB0_CLK_REG', 'SUN8IW20_USB1_CLK_REG',
  ]);
  const clocks: Record<string, string> = {
    cpux_clk: 'CPUX_AXI_APB_CLK', psi_ahb_clk: 'PSI_AHB_CLK', apb0_clk: 'APB0_CLK', apb1_clk: 'APB1_CLK',
    de0_clk: 'DE0_CLK', bus_de0_clk: 'DE0_GATE_RST', di_clk: 'DI_CLK', bus_di_clk: 'DI_GATE_RST',
    g2d_clk: 'G2D_CLK', bus_g2d_clk: 'G2D_GATE_RST', ce_clk: 'CE_CLK', bus_ce_clk: 'CE_GATE_RST',
    ve_clk: 'VE_CLK', bus_ve_clk: 'VE_GATE_RST', bus_dma_clk: 'DMA_GATE_RST', bus_msgbox0_clk: 'MSGBOX_GATE_RST',
    bus_spinlock_clk: 'SPINLOCK_GATE_RST', bus_hstimer_clk: 'HSTIMER_GATE_RST', avs_clk: 'AVS_CLK',
    bus_dbg_clk: 'DBG_GATE_RST', bus_pwm_clk: 'PWM_GATE_RST', bus_iommu_clk: 'IOMMU_GATE',
    dram_clk: 'DRAM_CLK', mbus_dma_clk: 'MBUS_GATE', bus_dram_clk: 'DRAM_GATE_RST',
    mmc0_clk: 'MMC0_CLK', mmc1_clk: 'MMC1_CLK', mmc2_clk: 'MMC2_CLK', bus_mmc0_clk: 'MMC_GATE_RST',
    bus_uart0_clk: 'UART_GATE_RST', bus_i2c0_clk: 'I2C_GATE_RST', bus_can0_clk: 'CAN_GATE_RST',
    spi0_clk: 'SPI0_CLK', spi1_clk: 'SPI1_CLK', bus_spi0_clk: 'SPI_GATE_RST',
    emac0_25m_clk: 'EMAC0_25M_CLK', bus_emac0_clk: 'EMAC_GATE_RST', bus_gpadc_clk: 'GPADC_GATE_RST',
    bus_ths_clk: 'THS_GATE_RST', audio_codec_dac_clk: 'AUDIO_CODEC_DAC_CLK',
    audio_codec_adc_clk: 'AUDIO_CODEC_ADC_CLK', bus_audio_codec_clk: 'AUDIO_CODEC_GATE_RST',
    bus_ohci0_clk: 'USB_GATE_RST', bus_lradc_clk: 'LRADC_GATE_RST', tcon_lcd0_clk: 'TCON_LCD0_CLK',
    bus_tcon_lcd0_clk: 'TCON_LCD0_GATE_RST', tcon_tv_clk: 'TCON_TV_CLK', bus_tcon_tv_clk: 'TCON_TV_GATE_RST',
    bus_tpadc_clk: 'TPADC_GATE_RST', dsp_clk: 'DSP_CLK', bus_dsp_cfg_clk: 'DSP_GATE_RST',
  };
  for (const [clk, label] of Object.entries(clocks)) {
    // The register is the first 0x argument of the macro.
    ccu.add(Number(ccuC.match(new RegExp(`static SUNXI_CCU_\\w+\\(${clk},[^;]*?\\b(0x[0-9a-f]{3})\\b[^;]*;`))), label);
  }

  const iommuH = load('drivers/iommu/sunxi-iommu.h');
  const perMaster = (stem: string, n: number) => range(n).map((i) => `${stem}${i}`);
  table.block('IOMMU', cite('drivers/iommu/sunxi-iommu.h, CONFIG_ARCH_SUN8IW20 branch'), [{ base: 0x02010000, size: 0x1000 }])
    .symbols(iommuH, [
      'IOMMU_VERSION_REG', 'IOMMU_RESET_REG', 'IOMMU_ENABLE_REG', 'IOMMU_BYPASS_REG', 'IOMMU_AUTO_GATING_REG',
      'IOMMU_WBUF_CTRL_REG', 'IOMMU_OOO_CTRL_REG', 'IOMMU_4KB_BDY_PRT_CTRL_REG', 'IOMMU_TTB_REG',
      'IOMMU_TLB_ENABLE_REG', 'IOMMU_TLB_PREFETCH_REG', 'IOMMU_TLB_FLUSH_ENABLE_REG',
      'IOMMU_TLB_IVLD_MODE_SEL_REG', 'IOMMU_TLB_IVLD_START_ADDR_REG', 'IOMMU_TLB_IVLD_END_ADDR_REG',
      'IOMMU_TLB_IVLD_ADDR_REG', 'IOMMU_TLB_IVLD_ADDR_MASK_REG', 'IOMMU_TLB_IVLD_ENABLE_REG',
      'IOMMU_PC_IVLD_MODE_SEL_REG', 'IOMMU_PC_IVLD_ADDR_REG', 'IOMMU_PC_IVLD_START_ADDR_REG',
      'IOMMU_PC_IVLD_ENABLE_REG', 'IOMMU_PC_IVLD_END_ADDR_REG', ...perMaster('IOMMU_DM_AUT_CTRL_REG', 8),
      'IOMMU_DM_AUT_OVWT_REG', 'IOMMU_INT_ENABLE_REG', 'IOMMU_INT_CLR_REG', 'IOMMU_INT_STA_REG',
      ...perMaster('IOMMU_INT_ERR_ADDR_REG', 9), ...perMaster('IOMMU_INT_ERR_DATA_REG', 9),
      'IOMMU_L1PG_INT_REG', 'IOMMU_L2PG_INT_REG', 'IOMMU_VA_REG', 'IOMMU_VA_DATA_REG', 'IOMMU_VA_CONFIG_REG',
      'IOMMU_PMU_ENABLE_REG', 'IOMMU_PMU_CLR_REG', ...perMaster('IOMMU_PMU_ACCESS_LOW_REG', 9),
      ...perMaster('IOMMU_PMU_ACCESS_HIGH_REG', 9), ...perMaster('IOMMU_PMU_HIT_LOW_REG', 9),
      ...perMaster('IOMMU_PMU_HIT_HIGH_REG', 9), ...perMaster('IOMMU_PMU_TL_LOW_REG', 7),
      ...perMaster('IOMMU_PMU_TL_HIGH_REG', 7), ...perMaster('IOMMU_PMU_ML_REG', 7),
    ]);

  // Timer and watchdog are separate nodes in the stock DTS.
  const timerC = load('drivers/clocksource/timer-sun4i.c');
  const timer = table.block('TIMER', cite('drivers/clocksource/timer-sun4i.c (allwinner,sun4i-a10-timer), timers 0 and 1'),
    [{ base: 0x02050000, size: 0xa0 }]);
  timer.symbols(timerC, ['TIMER_IRQ_EN_REG', 'TIMER_IRQ_ST_REG']);
  for (const n of [0, 1]) {
    timer.add(timerC.value('TIMER_CTL_REG', n), `TIMER${n}_CTL_REG`);
    timer.add(timerC.value('TIMER_INTVAL_REG', n), `TIMER${n}_INTVAL_REG`);
    timer.add(timerC.value('TIMER_CNTVAL_REG', n), `TIMER${n}_CNTVAL_REG`);
  }
  const wdtC = load('drivers/watchdog/sunxi_wdt.c');
  const wdt = table.block('WDT', cite('drivers/watchdog/sunxi_wdt.c, sun6i_wdt_reg'), [{ base: 0x020500a0, size: 0x20 }]);
  const wdtRegs = wdtC.match(/struct sunxi_wdt_reg sun6i_wdt_reg = \{([^}]*)\}/);
  for (const f of ['wdt_ctrl', 'wdt_cfg', 'wdt_mode']) {
    wdt.add(Number(new RegExp(`\\.${f}\\s*=\\s*(0x\\w+)`).exec(wdtRegs)?.[1] ?? NaN), f.toUpperCase());
  }

  // Registers that share an offset (DLAB, read and write views) are listed together.
  const uartH = load('drivers/tty/serial/sunxi-uart.h');
  const uart = table.block('UART', cite('drivers/tty/serial/sunxi-uart.h'),
    range(6).map((n) => ({ base: 0x02500000 + n * 0x400, size: 0x400 })));
  for (const group of [
    ['RBR', 'THR', 'DLL'], ['DLH', 'IER'], ['IIR', 'FCR'], ['LCR'], ['MCR'], ['LSR'], ['MSR'], ['SCH'], ['USR'],
    ['TFL'], ['RFL'], ['HALT'], ['RS485'],
  ]) {
    const at = group.map((g) => uartH.value(`SUNXI_UART_${g}`));
    if (at.some((v) => v !== at[0])) throw new Error(`UART group ${group.join('/')} is not one offset`);
    uart.add(at[0]!, `SUNXI_UART_${group.join('/')}`);
  }

  const twiC = load('drivers/i2c/busses/i2c-sunxi.c');
  table.block('TWI', cite('drivers/i2c/busses/i2c-sunxi.c'), range(4).map((n) => ({ base: 0x02502000 + n * 0x400, size: 0x400 })))
    .symbols(twiC, [
      'I2C_ADDR', 'I2C_XADDR', 'I2C_DATA', 'I2C_CNTR', 'I2C_STAT', 'I2C_CCR', 'I2C_SRST', 'I2C_EFR', 'I2C_LCR',
      'I2C_VERSION', 'I2C_DRV_CTRL', 'I2C_DRV_CFG', 'I2C_DRV_SLV', 'I2C_DRV_FMT', 'I2C_DRV_BUS_CTRL',
      'I2C_DRV_INT_CTRL', 'I2C_DRV_DMA_CFG', 'I2C_DRV_FIFO_CON', 'I2C_DRV_SEND_FIFO_ACC', 'I2C_DRV_RECV_FIFO_ACC',
    ]);

  // DMAC: 8 channels (dma-channels in the stock DTS).
  const dmaC = load('drivers/dma/sun6i-dma.c');
  const dma = table.block('DMAC', cite('drivers/dma/sun6i-dma.c, sun50iw9_dma_cfg; 8 channels from the stock DTS'),
    [{ base: 0x03002000, size: 0x1000 }]);
  for (const n of [0, 1]) {
    dma.add(dmaC.value('DMA_IRQ_EN', n), `DMA_IRQ_EN${n}`);
    dma.add(dmaC.value('DMA_IRQ_STAT', n), `DMA_IRQ_STAT${n}`);
  }
  dma.symbols(dmaC, ['SUNXI_H3_DMA_GATE', 'DMA_STAT']);
  const chanBase = Number(dmaC.match(/pchan->base = sdc->base \+ (0x\w+) \+ i \* 0x\w+;/));
  const chanStride = Number(dmaC.match(/pchan->base = sdc->base \+ 0x\w+ \+ i \* (0x\w+);/));
  for (const ch of range(8)) {
    for (const reg of ['ENABLE', 'PAUSE', 'LLI_ADDR', 'CUR_CFG', 'CUR_SRC', 'CUR_DST', 'CUR_CNT', 'CUR_PARA']) {
      dma.add(chanBase + ch * chanStride + dmaC.value(`DMA_CHAN_${reg}`), `DMA_CHAN${ch}_${reg}`);
    }
  }

  // GIC: banks for 256 interrupt ids; the distributor and CPU interface sit
  // at 0x03021000 and 0x03022000 in the stock DTS.
  const gicH = load('include/linux/irqchip/arm-gic.h');
  const gicd = table.block('GICD', cite('include/linux/irqchip/arm-gic.h, GIC_DIST_*'), [{ base: 0x03021000, size: 0x1000 }])
    .symbols(gicH, ['GIC_DIST_CTRL', 'GIC_DIST_CTR', 'GIC_DIST_IIDR', 'GIC_DIST_SOFTINT']);
  for (const [stem, idsPerReg] of [
    ['IGROUP', 32], ['ENABLE_SET', 32], ['ENABLE_CLEAR', 32], ['PENDING_SET', 32], ['PENDING_CLEAR', 32],
    ['ACTIVE_SET', 32], ['ACTIVE_CLEAR', 32], ['PRI', 4], ['TARGET', 4], ['CONFIG', 16],
  ] as const) {
    range(256 / idsPerReg).forEach((i) => gicd.add(gicH.value(`GIC_DIST_${stem}`) + i * 4, `GIC_DIST_${stem}[${i}]`));
  }
  table.block('GICC', cite('include/linux/irqchip/arm-gic.h, GIC_CPU_*'), [{ base: 0x03022000, size: 0x2000 }])
    .symbols(gicH, [
      'GIC_CPU_CTRL', 'GIC_CPU_PRIMASK', 'GIC_CPU_BINPOINT', 'GIC_CPU_INTACK', 'GIC_CPU_EOI', 'GIC_CPU_RUNNINGPRI',
      'GIC_CPU_HIGHPRI', 'GIC_CPU_ALIAS_BINPOINT', 'GIC_CPU_ACTIVEPRIO', 'GIC_CPU_IDENT', 'GIC_CPU_DEACTIVATE',
    ]);

  // SMHC0 and SMHC1 are v5p3x in the stock DTS. SMHC2 (v4p6x) is left out.
  const mmcH = load('drivers/mmc/host/sunxi-mmc.h');
  const mmc53 = load('drivers/mmc/host/sunxi-mmc-v5p3x.c');
  table.block('SMHC', cite('drivers/mmc/host/sunxi-mmc.h and sunxi-mmc-v5p3x.c'),
    [0, 1].map((n) => ({ base: 0x04020000 + n * 0x1000, size: 0x1000 })))
    .symbols(mmcH, [
      'SDXC_REG_GCTRL', 'SDXC_REG_CLKCR', 'SDXC_REG_TMOUT', 'SDXC_REG_WIDTH', 'SDXC_REG_BLKSZ', 'SDXC_REG_BCNTR',
      'SDXC_REG_CMDR', 'SDXC_REG_CARG', 'SDXC_REG_RESP0', 'SDXC_REG_RESP1', 'SDXC_REG_RESP2', 'SDXC_REG_RESP3',
      'SDXC_REG_IMASK', 'SDXC_REG_MISTA', 'SDXC_REG_RINTR', 'SDXC_REG_STAS', 'SDXC_REG_FTRGL', 'SDXC_REG_FUNS',
      'SDXC_REG_CBCR', 'SDXC_REG_BBCR', 'SDXC_REG_DBGC', 'SDXC_REG_A12A', 'SDXC_REG_HWRST', 'SDXC_REG_DMAC',
      'SDXC_REG_DLBA', 'SDXC_REG_IDST', 'SDXC_REG_IDIE', 'SDXC_REG_CHDA', 'SDXC_REG_CBDA', 'SDXC_REG_FIFO',
    ])
    .symbols(mmc53, [
      'SDXC_REG_CSDC', 'SDXC_REG_SD_NTSR', 'SDXC_REG_THLD', 'SDXC_REG_EDSD', 'SDXC_REG_DRV_DL', 'SDXC_REG_SAMP_DL',
      'SDXC_REG_DS_DL', 'SDXC_REG_SMCV', 'SDXC_REG_NTDL_HS400',
    ]);

  // DE2: block bases from de_rtmx_init(). DISP0 has one video and one UI
  // channel, DISP1 one video channel (sun8iw20_de_num_chns in de_feat.c).
  const DISP2 = 'drivers/video/fbdev/sunxi/disp2/disp/de/lowlevel_v2x';
  const rtmxH = load(`${DISP2}/de_rtmx_type.h`);
  const rtmxC = load(`${DISP2}/de_rtmx.c`);
  const de = table.block('DE2', cite(`${DISP2}/de_rtmx_type.h; bases from de_rtmx_init() in de_rtmx.c`),
    [{ base: 0x05000000, size: 0x400000 }]);
  for (const disp of [0, 1]) {
    const hex = (v: number) => '0x' + v.toString(16).padStart(8, '0');
    const at = (v: string, page: number) => {
      const want = (disp + 1) * 0x100000 + page * 0x1000;
      rtmxC.match(new RegExp(`(${v}_base = reg_base \\+ ${hex(want)};)`));
      return want;
    };
    const glb = at('glb', 0);
    const ovl = at('ovl', 2);
    de.struct(rtmxH, '__glb_reg_t', glb, `disp${disp}.`);
    de.struct(rtmxH, '__bld_reg_t', at('apb', 1), `disp${disp}.`);
    de.struct(rtmxH, '__vi_ovl_reg_t', ovl, `disp${disp}.ch0.`);
    if (disp === 0) de.struct(rtmxH, '__ui_ovl_reg_t', ovl + 0x1000, 'disp0.ch1.');
  }

  const lcdH = load(`${DISP2}/de_lcd_type.h`);
  table.block('TCON', cite(`${DISP2}/de_lcd_type.h, struct __de_lcd_dev_t`),
    [{ base: 0x05461000, size: 0x1000 }, { base: 0x05470000, size: 0x1000 }])
    .struct(lcdH, '__de_lcd_dev_t');

  return table.out;
}

function buildN32(sdk: string): RegisterFile {
  const raw = execFileSync('git', ['-C', sdk, 'show', `${N32_COMMIT}:${N32_HEADER}`], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60_000,
  });
  const h = new Source(N32_HEADER, raw);
  const table = new Table();
  const add = (block: string, struct: string, size: number, units: string[]) => {
    table.block(block, `N32G45x-SDK@${N32_COMMIT.slice(0, 12)} ${N32_HEADER} (${struct})`,
      units.map((u) => ({ label: u.replace(/_R$/, ''), base: h.value(`${u}_BASE`), size })))
      .struct(h, struct);
  };
  const units = (stem: string, ids: (number | string)[]) => ids.map((i) => `${stem}${i}`);
  add('RCC', 'RCC_Module', 0x400, ['RCC']);
  add('PWR', 'PWR_Module', 0x400, ['PWR']);
  add('AFIO', 'AFIO_Module', 0x400, ['AFIO']);
  add('EXTI', 'EXTI_Module', 0x400, ['EXTI']);
  add('GPIO', 'GPIO_Module', 0x400, units('GPIO', ['A', 'B', 'C', 'D', 'E', 'F', 'G']));
  add('USART', 'USART_Module', 0x400, ['USART1', 'USART2', 'USART3', 'UART4', 'UART5', 'UART6', 'UART7']);
  add('SPI', 'SPI_Module', 0x400, units('SPI', [1, 2, 3]));
  add('I2C', 'I2C_Module', 0x400, units('I2C', [1, 2, 3, 4]));
  add('TIM', 'TIM_Module', 0x400, units('TIM', [1, 2, 3, 4, 5, 6, 7, 8]));
  add('ADC', 'ADC_Module', 0x400, units('ADC', [1, 2, 3, 4]));
  add('DMA', 'DMA_Module', 0x400, units('DMA', [1, 2]));
  add('IWDG', 'IWDG_Module', 0x400, ['IWDG']);
  add('FLASH', 'FLASH_Module', 0x400, ['FLASH_R']);
  return table.out;
}

const bsp = requireEnv('AD5M_BSP_KERNEL', 'the Tina BSP kernel source tree (Linux 5.4.61)');
const sdk = requireEnv('AD5M_N32_SDK', `a git clone of NSING-Community/N32G45x-SDK that has commit ${N32_COMMIT}`);
const root = resolve(import.meta.dir, '..');
for (const [file, data] of [['regs-t113.json', buildT113(bsp)], ['regs-n32g455.json', buildN32(sdk)]] as const) {
  writeFileSync(join(root, 'web/src/panels', file), JSON.stringify(data, null, 1) + '\n');
  console.log(`${file}: ` + Object.entries(data.regions).map(([k, v]) => `${k}:${Object.keys(v).length}`).join(' '));
}
