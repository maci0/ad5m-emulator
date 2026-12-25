// Prints a sliced file with the stock Klipper on ad5m-boards, input shaping on
// as in the stock config, and saves the deposition records.
//
// Usage: bun tools/verify/klippy-print.ts OUT_DIR [--lines N] [--config-add FILE]
//                                         [--mesh PROFILE] [--z-offset MM] [--plan]
//
// Prints $GX as firmwareExe does: M23, M26 to the end of the header, M24. With
// --lines it prints only the first N lines, from OUT_DIR/print.gcode. The config
// that Klipper reads is in OUT_DIR, with the text of --config-add at its end;
// --mesh loads a profile from it. Writes OUT_DIR/deposits.bin, raw Ad5mDepRecord
// structs. --plan also saves Klipper's own list of planned moves as plan.json; it
// is for finding the cause of a difference, and the comparison does not read it.
// Needs the environment of tests/plant/klippy.sh.
// SPDX-License-Identifier: GPL-2.0-or-later

import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { given } from '../../tests/lib/paths.ts';
import { Boards, fields } from '../../tests/plant/rig.ts';
import { AD5M_DEP_RING_LEN } from '../../web/src/twin/layout.gen.ts';
import { numberFrom, parse, run, UsageError } from '../image/args.ts';

interface Print { out: string; source: string; start: number; mesh?: string; zOffset: number; plan: boolean }

/** The first `count` lines of `data`. */
function firstLines(data: Buffer, count: number): Buffer {
  let end = 0;
  for (let i = 0; i < count && end < data.length; i++) {
    const at = data.indexOf('\n', end);
    end = at < 0 ? data.length : at + 1;
  }
  return data.subarray(0, end);
}

async function print(rig: Boards, { out, source, start, mesh, zOffset, plan }: Print): Promise<void> {
  const name = basename(source);
  await rig.ready();
  copyFileSync(source, join(rig.dir, name));
  await rig.gcode('M104 S220\nM140 S50\nG28', 90);
  await rig.gcode('G90\nG1 X0 Y0 Z10 F6000\nM109 S220\nM190 S50', 400);
  if (mesh) {
    await rig.gcode(`BED_MESH_PROFILE LOAD=${mesh}`);
    const { profile_name: loaded } = await rig.query('bed_mesh');
    if (loaded !== mesh) throw new Error(`mesh ${mesh} is not loaded: ${JSON.stringify(loaded)}`);
  }
  await rig.gcode(`SET_GCODE_OFFSET Z=${zOffset.toFixed(3)} MOVE=1\nM400`);
  await rig.sleep(1);
  if (plan) await rig.call('motion_report/dump_trapq', { name: 'toolhead', response_template: { dump: 1 } });
  const { dep_head: head } = await rig.twin.state();
  await rig.gcode(`M23 /${name}\nM26 S${start}\nM24`);
  const took = await rig.wait('print', async () => {
    const { state, message } = await rig.query('print_stats');
    if (state === 'error') throw new Error(String(message));
    return state === 'complete';
  }, 1200);
  await rig.gcode('M400');
  await rig.sleep(1);
  const count = (await rig.twin.state()).dep_head - head;
  if (count > AD5M_DEP_RING_LEN) throw new Error(`${count} records do not fit the ring`);
  writeFileSync(join(out, 'deposits.bin'), Buffer.concat(Array.from({ length: count }, (_, i) => rig.twin.deposit(head + i))));
  if (plan) writeFileSync(join(out, 'plan.json'), JSON.stringify(rig.dumps.flatMap(({ data }) => data)));
  const { input_shaper: shaper } = fields((await rig.query('configfile')).settings);
  console.log(`${count} records in ${took.toFixed(0)} s, shaper ${JSON.stringify(shaper)}`);
}

await run('usage: bun tools/verify/klippy-print.ts OUT_DIR [--lines N] [--config-add FILE] [--mesh PROFILE] [--z-offset MM] [--plan]', async (args) => {
  const { values, positionals } = parse({
    args, allowPositionals: true,
    options: {
      lines: { type: 'string' }, 'config-add': { type: 'string' }, mesh: { type: 'string' }, 'z-offset': { type: 'string', default: '0' }, plan: { type: 'boolean', default: false },
    },
  });
  if (positionals.length !== 1) throw new UsageError('OUT_DIR is needed');
  const zOffset = numberFrom(values['z-offset']);
  const lines = values.lines === undefined ? 0 : numberFrom(values.lines);
  const out = resolve(positionals[0]!);
  mkdirSync(out, { recursive: true });
  let source = given('GX');
  const data = readFileSync(source);
  let start = data.readUInt32LE(0x18);
  if (lines) {
    source = join(out, 'print.gcode');
    writeFileSync(source, firstLines(data.subarray(start), lines));
    start = 0;
  }
  for (const name of ['printer.base.cfg', 'printer.cfg']) copyFileSync(join(given('AD5M_CONFIG'), name), join(out, name));
  if (values['config-add']) appendFileSync(join(out, 'printer.cfg'), `\n${readFileSync(values['config-add'], 'utf8')}`);
  process.env.AD5M_CONFIG = out;

  const rig = await Boards.open('shaped', 'shift=4');
  let ok = false;
  try {
    await print(rig, { out, source, start, mesh: values.mesh, zOffset, plan: values.plan });
    ok = true;
  } finally {
    await rig.close(!ok);
  }
  return 0;
});
