#!/usr/bin/env bun
/**
 * Parse qemu/overlay/include/hw/ad5m/twin_state.h and generate
 * web/src/twin/layout.gen.ts with constants, enums, struct sizes and
 * field offsets under standard C alignment rules.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

interface FieldDef {
  name: string;
  cType: string;
  count: number;
  elemSize: number;
  align: number;
  offset: number;
}

interface StructDef {
  name: string;
  size: number;
  align: number;
  fields: FieldDef[];
}

interface EnumDef {
  name: string;
  values: { name: string; value: number }[];
}

const C_TYPE_INFO: Record<string, { size: number; align: number }> = {
  char: { size: 1, align: 1 },
  int8_t: { size: 1, align: 1 },
  uint8_t: { size: 1, align: 1 },
  int16_t: { size: 2, align: 2 },
  uint16_t: { size: 2, align: 2 },
  int32_t: { size: 4, align: 4 },
  uint32_t: { size: 4, align: 4 },
  int64_t: { size: 8, align: 8 },
  uint64_t: { size: 8, align: 8 },
  float: { size: 4, align: 4 },
  double: { size: 8, align: 8 },
};

function alignUp(offset: number, align: number): number {
  return (offset + align - 1) & ~(align - 1);
}

function evalConstExpr(expr: string, known: Record<string, number>): number {
  const cleaned = expr
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
    .trim();
  const withValues = cleaned
    .replace(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g, (id) => {
      if (id in known) return String(known[id]);
      return id;
    })
    .replace(/\b(0x[0-9a-fA-F]+|\d+)[uUlL]+\b/g, '$1');
  if (!/^[0-9xXa-fA-F+\-*/()<>\s&|^~]+$/.test(withValues)) {
    throw new Error(`Unsupported constant expression: ${expr} -> ${withValues}`);
  }
  const fn = new Function(`return (${withValues});`) as () => number;
  const val = fn();
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`Constant expression did not evaluate to finite number: ${expr}`);
  }
  return val;
}

export function parseTwinHeader(src: string): {
  defines: { name: string; value: number }[];
  enums: EnumDef[];
  structs: StructDef[];
} {
  const known: Record<string, number> = {};
  const defines: { name: string; value: number }[] = [];

  for (const line of src.split(/\r?\n/)) {
    const m = /^\s*#define\s+([A-Z_][A-Z0-9_]*)\s+(.+)$/.exec(line);
    if (!m) continue;
    const name = m[1]!;
    const raw = m[2]!.replace(/\/\*.*?\*\//g, '').replace(/\/\/.*$/, '').trim();
    if (!raw || name.endsWith('_H')) continue;
    const value = evalConstExpr(raw, known);
    known[name] = value;
    defines.push({ name, value });
  }

  const enums: EnumDef[] = [];
  const enumRe = /typedef\s+enum\s+\w+\s*\{([\s\S]*?)\}\s*(\w+)\s*;/g;
  let em: RegExpExecArray | null;
  while ((em = enumRe.exec(src)) !== null) {
    const body = em[1]!.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const enumName = em[2]!;
    const values: { name: string; value: number }[] = [];
    let nextVal = 0;
    for (const part of body.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = /^(\w+)\s*=\s*(.+)$/.exec(trimmed);
      if (eq) {
        nextVal = evalConstExpr(eq[2]!, known);
        values.push({ name: eq[1]!, value: nextVal });
        known[eq[1]!] = nextVal;
        nextVal++;
      } else {
        values.push({ name: trimmed, value: nextVal });
        known[trimmed] = nextVal;
        nextVal++;
      }
    }
    enums.push({ name: enumName, values });
  }

  const structs: StructDef[] = [];
  const structRe = /typedef\s+struct\s+\w+\s*\{([\s\S]*?)\}\s*(\w+)\s*;/g;
  let sm: RegExpExecArray | null;
  while ((sm = structRe.exec(src)) !== null) {
    const body = sm[1]!.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const structName = sm[2]!;
    const fields: FieldDef[] = [];
    let offset = 0;
    let maxAlign = 1;

    for (const rawLine of body.split(';')) {
      const line = rawLine.trim();
      if (!line) continue;
      const fm = /^(\w+)\s+(\w+)(?:\s*\[\s*([^\]]+)\s*\])?$/.exec(line);
      if (!fm) {
        throw new Error(`Cannot parse field in ${structName}: "${line}"`);
      }
      const cType = fm[1]!;
      const name = fm[2]!;
      const info = C_TYPE_INFO[cType];
      if (!info) {
        throw new Error(`Unknown C type "${cType}" in ${structName}.${name}`);
      }
      const count = fm[3] ? evalConstExpr(fm[3], known) : 1;
      offset = alignUp(offset, info.align);
      if (info.align > maxAlign) maxAlign = info.align;
      fields.push({
        name,
        cType,
        count,
        elemSize: info.size,
        align: info.align,
        offset,
      });
      offset += info.size * count;
    }

    const size = alignUp(offset, maxAlign);
    structs.push({ name: structName, size, align: maxAlign, fields });
  }

  return { defines, enums, structs };
}

function generateTs(parsed: ReturnType<typeof parseTwinHeader>): string {
  const lines: string[] = [
    '// Generated by scripts/gen-twin-layout.ts from qemu/overlay/include/hw/ad5m/twin_state.h.',
    '// Do not edit by hand.',
    '// SPDX-License-Identifier: GPL-2.0-or-later',
    '',
  ];

  for (const d of parsed.defines) {
    const formatted =
      d.name === 'AD5M_TWIN_MAGIC' ? `0x${(d.value >>> 0).toString(16)}` : String(d.value);
    lines.push(`export const ${d.name} = ${formatted};`);
  }
  lines.push('');

  for (const e of parsed.enums) {
    lines.push(`export const ${e.name} = {`);
    for (const v of e.values) {
      lines.push(`  ${v.name}: ${v.value},`);
    }
    lines.push(`} as const;`);
    lines.push(`export type ${e.name}Value = (typeof ${e.name})[keyof typeof ${e.name}];`);
    lines.push('');
  }

  for (const s of parsed.structs) {
    const upper = s.name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
    lines.push(`export const ${upper}_SIZE = ${s.size};`);
    lines.push(`export const ${upper}_ALIGN = ${s.align};`);
    lines.push(`export const ${s.name}Layout = {`);
    for (const f of s.fields) {
      lines.push(`  ${f.name}: ${f.offset},`);
    }
    lines.push(`} as const;`);
    lines.push('');
  }

  return lines.join('\n');
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '..');
  const headerPath = resolve(root, 'qemu/overlay/include/hw/ad5m/twin_state.h');
  const outPath = resolve(root, 'web/src/twin/layout.gen.ts');
  const src = readFileSync(headerPath, 'utf8');
  const parsed = parseTwinHeader(src);
  const ts = generateTs(parsed);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, ts, 'utf8');
  console.log(`Wrote ${outPath} (${parsed.defines.length} defines, ${parsed.enums.length} enums, ${parsed.structs.length} structs)`);
}
