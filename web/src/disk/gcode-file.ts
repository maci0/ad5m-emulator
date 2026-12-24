// What the page can tell about a file that the visitor wants to print, before
// the printer sees it. Slicers write their settings as comments: OrcaSlicer at
// the end of the file, others at its start.
// SPDX-License-Identifier: GPL-2.0-or-later

import { nameKey, type StickFile } from './usb-stick';

/** What the official firmware lists (seen with 5.2.0; .gco is not in its list). */
const PRINT = /.\.(gcode|gx|g|3mf)$/i;
/** What the display of Forge-X lists (VALID_GCODE_EXTS in feather/files.py, 1.4.2). */
const FORGE_X_PRINT = /\.(gcode|g|gco)$/i;
const MODEL = /.\.(stl|obj|step|stp|amf|ply)$/i;
const BINARY = /.\.bgcode$/i;
/** Bytes looked at on each end. The settings of OrcaSlicer are about 20 KB. */
const LOOK = 256 * 1024;
/** Of the list at the end of a zip file. */
const MAX_LIST = 4 * 1024 * 1024;

/** A file for printing, also one that the printer cannot take. */
export const isPrint = (name: string): boolean => PRINT.test(name) || MODEL.test(name) || BINARY.test(name);

export interface Verdict {
  /** Why it is no use on the stick, for the visitor. */
  refused: string | null;
  /** What may go wrong with it. */
  warning: string | null;
}

const no = (refused: string): Verdict => ({ refused, warning: null });

export async function examine({ name, data }: StickFile): Promise<Verdict> {
  if (MODEL.test(name)) return no(`${name} is a model, not G-code. Slice it first, for example with OrcaSlicer.`);
  if (BINARY.test(name)) return no(binary(name));
  if (data.size === 0) return no(`${name} is empty.`);
  if (/\.3mf$/i.test(name)) {
    return await hasPlate(data) ? { refused: null, warning: null }
      : no(`${name} has no G-code in it. Slice it, then export the sliced file, for example with "Export plate sliced file" in OrcaSlicer.`);
  }
  const text = async (from: number, to: number) => new TextDecoder().decode(await data.slice(from, to).arrayBuffer());
  const head = await text(0, LOOK);
  if (head.startsWith('GCDE')) return no(binary(name));
  return { refused: null, warning: otherPrinter(name, `${head}\n${data.size > LOOK ? await text(Math.max(LOOK, data.size - LOOK), data.size) : ''}`) };
}

/**
 * Whether a file moves the print head before it is homed. Klipper stops such a
 * print with "Must home axis first" (klippy/toolhead.py). The official firmware
 * homes by itself, Forge-X in its START_PRINT.
 */
export async function movesUnhomed({ name, data }: StickFile): Promise<boolean> {
  if (!/\.(gcode|g)$/i.test(name)) return false;
  const first = /^[ \t]*(?:(?:N\d+ *)?G0*[0-3][ \t]+[^;\n]*[XYZ]|G28\b|START_PRINT\b)/im.exec(await data.slice(0, LOOK).text())?.[0];
  return first !== undefined && !/G28|START_PRINT/i.test(first);
}

const binary = (name: string) => `${name} is binary G-code, which the printer does not read. Switch that off in the slicer and export again.`;

function otherPrinter(name: string, text: string): string | null {
  const setting = (key: string) => new RegExp(`^; *${key} *= *(.+)$`, 'm').exec(text)?.[1]?.trim();
  const model = setting('printer_model');
  if (model) return /adventurer\s*5m/i.test(model) ? null : `${name} was sliced for ${model.slice(0, 60)}, not for the Adventurer 5M Pro. It may leave the bed.`;
  const points = [...(setting('printable_area') ?? setting('bed_shape') ?? '').matchAll(/(-?[\d.]+)x(-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
  if (points.length < 3 || points.every((p) => p.every((v) => Math.abs(v) <= 111))) return null;
  return `${name} was sliced for another bed: here the middle of the bed is 0, 0 and it reaches 110 mm to each side.`;
}

/** Whether a 3MF file, a zip, holds G-code. Its list of names is at its end (APPNOTE.TXT 4.3.12, 4.3.16). */
async function hasPlate(data: Blob): Promise<boolean> {
  const from = Math.max(0, data.size - 65_557);
  const end = new DataView(await data.slice(from).arrayBuffer());
  for (let at = end.byteLength - 22; at >= 0; at--) {
    if (end.getUint32(at, true) !== 0x06054b50) continue;
    const [size, start] = [end.getUint32(at + 12, true), end.getUint32(at + 16, true)];
    if (size > MAX_LIST || start + size > data.size) return false;
    // The names stand in it as they are.
    return /Metadata\/plate_\d+\.gcode/.test(new TextDecoder('latin1').decode(await data.slice(start, start + size).arrayBuffer()));
  }
  return false;
}

/**
 * Signs that the font of the official firmware 5.2.0 draws as empty boxes or
 * leaves out: emoji, and all but the scripts seen right on its display.
 */
const UNREADABLE =
  /(?:[^\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Common}\p{Script=Inherited}]|[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f])+/gu;

/** What the fonts of Forge-X lack, which leave it blank (unicode_ranges in ui/font_metrics.json, 1.4.2): all but these signs of Latin and Cyrillic. */
const FORGE_X_UNREADABLE =
  /[^ -~¡ª«·º»¿-ÄÇ-ÏÑ-ÖÙ-Üß-äç-ïñ-öù-üÿŒœŸЁЄІЇЎА-яёєіїўҐґ\u2010\u2013\u2014‘-‚“-„•…‹›€]/gu;

/** `ż` is `z` there. */
const plainLetter = (sign: string): string => sign.normalize('NFD').replaceAll(FORGE_X_UNREADABLE, '');

/** A name that can be found on the display, for one that cannot be read there. `taken`: by nameKey(). `forgeX`: it is that of Forge-X. */
export function readable(name: string, taken: ReadonlySet<string>, forgeX = false): string {
  const clean = forgeX ? name.normalize('NFC').replaceAll(FORGE_X_UNREADABLE, plainLetter) : name.replaceAll(UNREADABLE, '');
  if (clean === name) return name;
  const dot = clean.lastIndexOf('.');
  const stem = clean.slice(0, dot).trim();
  const base = /[\p{L}\p{N}]/u.test(stem) ? stem : 'print';
  let next = base + clean.slice(dot);
  for (let n = 2; taken.has(nameKey(next)); n++) next = `${base} ${n}${clean.slice(dot)}`;
  return next;
}

/** Whose display the printer shows. */
export type Shown = 'official' | 'forge-x' | null;

/**
 * `forgeX`: its version as the disk had it before the printer started, null without it, undefined if not known. `home`:
 * the official home screen was seen since. Forge-X can take itself off in a start, be skipped, or leave the display to
 * the official software.
 */
export const shownBy = (forgeX: string | null | undefined, own: boolean, home: boolean): Shown =>
  home || (forgeX === null && !own) ? 'official' : typeof forgeX === 'string' ? 'forge-x' : null;

/** Whether that display has a file of this name in its list. */
export const lists = (name: string, shown: 'official' | 'forge-x'): boolean => (shown === 'official' ? PRINT : FORGE_X_PRINT).test(name);

/** The way to the print on the display. `files`: their names. `unhomed`: those that Forge-X will not print. */
export function wayText(files: readonly string[], shown: Shown, forgeXReads: boolean, unhomed: readonly string[] = []): string {
  const file = files.length === 1 ? files[0]! : null;
  const it = file ?? 'the file';
  const official = `the printing symbol on the left, the tab with the USB stick, ${it}, the green button`;
  const forgeX = `MENU, PRINT FILES, USB, ${it}, START PRINT`;
  if (shown === 'forge-x' && forgeXReads) {
    const some = (names: readonly string[]) => names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');
    const hidden = files.filter((n) => !FORGE_X_PRINT.test(n));
    const wrong = [
      ...(hidden.length > 0 ? [`The display of Forge-X does not list ${some(hidden)}. Export from the slicer as .gcode, or print with the official firmware.`] : []),
      ...(unhomed.length > 0 ? [`Forge-X will stop ${some(unhomed)} with "Must home axis first". Put START_PRINT into the start G-code of the slicer and slice again.`] : []),
    ];
    if (wrong.length > 0) return `${wrong.join(' ')}${hidden.length + unhomed.length < files.length ? ` For any other: ${forgeX}.` : ''}`;
  }
  // Its welcome screen, up until the setup is done or skipped, has no MENU.
  if (shown === 'forge-x') return forgeXReads ? `On the display: ${forgeX}. If it still welcomes you: I'LL SET IT UP MYSELF, SKIP SETUP.` : CANNOT;
  return `On the display: ${official}.${shown === null ? ` With Forge-X: ${forgeXReads ? forgeX : 'its display cannot read the stick'}.` : ''}`;
}

export const CANNOT = 'Forge-X cannot read the stick. Print with the official firmware instead.';
