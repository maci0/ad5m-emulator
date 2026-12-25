// Arguments of the programs here. A wrong one ends with status 2.
// SPDX-License-Identifier: GPL-2.0-or-later

import { parseArgs, type ParseArgsConfig } from 'node:util';

export class UsageError extends Error {}

type Options = NonNullable<ParseArgsConfig['options']>;

/** parseArgs() of node:util, for a program that also takes arguments without a name. */
export function parse<const T extends ParseArgsConfig>(config: T): ReturnType<typeof parseArgs<T>> {
  try {
    return parseArgs(config);
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
}

export function numberFrom(text: string): number {
  if (!text.trim() || Number.isNaN(Number(text))) throw new UsageError(`not a number: ${text}`);
  return Number(text);
}

/** The options in `args`. `required` lists those that must be there. */
export function options<const T extends Options>(args: readonly string[], spec: T, required: readonly (keyof T & string)[]) {
  const { values } = parse({ args: [...args], options: spec, strict: true });
  const missing = required.filter((name) => (values as Record<string, unknown>)[name] === undefined);
  if (missing.length) throw new UsageError(`needed: ${missing.map((m) => `--${m}`).join(', ')}`);
  return values;
}

/** Runs `main` with the arguments of the process and ends with its status. */
export async function run(usage: string, main: (args: string[]) => number | Promise<number>): Promise<never> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage);
    process.exit(0);
  }
  try {
    process.exit(await main(args));
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`${usage}\n\n${e.message}`);
      process.exit(2);
    }
    // With the place in the code only for a mistake of ours.
    const expected = e instanceof Error && !(e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError);
    console.error(expected ? e.message : e);
    process.exit(1);
  }
}
