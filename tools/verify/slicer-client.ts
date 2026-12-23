#!/usr/bin/env bun
// Sends a G-code file to a printer the way OrcaSlicer 2.5.4 does, for tests of
// `--net`. Written after its public source at tag v2.5.4, src/slic3r/Utils:
// Flashforge.cpp, TCPConsole.cpp, OctoPrint.cpp, Moonraker.cpp and Http.cpp.
//
// Usage: bun tools/verify/slicer-client.ts HOW HOST FILE.gcode [--start]
//
//   HOW   lines   print host "Flashforge" without serial number: port 8899
//         http    the same with both numbers, from the environment variables
//                 PRINTER_SERIAL and PRINTER_CODE: port 8898
//         octo    print host "Octo/Klipper"; HOST may have a port
//         moonraker  print host "Moonraker (Klipper)"; HOST may have a port
//   --start       starts the print ("Upload and Print")
//
// Exit codes: 0 sent, 1 refused, 2 bad usage.
// SPDX-License-Identifier: GPL-2.0-or-later

import { connect } from 'node:net';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';

const LINES_PORT = 8899;
const HTTP_PORT = 8898;
const PIECE = 4096;
const ANSWER_MS = 10_000;
const BEFORE_SAVE_MS = 3000;
const UPLOAD_S = 300;

/** Names in the printer's memory, as Flashforge.cpp makes them. `http` lets more through. */
export function printerName(file: string, http: boolean): string {
  return [...Buffer.from(basename(file))].map((byte) => {
    const c = String.fromCharCode(byte);
    if (/[0-9A-Za-z._-]/.test(c) || (http && byte >= 0x20 && !'<>[]:/\\|?*"'.includes(c))) return byte;
    return 0x5f;
  }).reduce((all, byte) => Buffer.concat([all, Buffer.of(byte)]), Buffer.alloc(0)).toString();
}

/** One connection: each command waits for a line "ok", data does not. Returns what the printer said. */
export function talk(host: string, port: number, commands: readonly string[], data?: Uint8Array): Promise<string> {
  return new Promise((done, fail) => {
    const sock = connect(port, host);
    let said = '';
    let line = '';
    let next = 0;
    const timer = setTimeout(() => sock.destroy(new Error(`no "ok" after ${JSON.stringify(commands[next - 1] ?? '')}; the printer said ${JSON.stringify(said)}`)), ANSWER_MS);
    const close = () => sock.end(() => sock.destroy());
    const send = () => {
      timer.refresh();
      if (next < commands.length) sock.write(`${commands[next++]}\n`);
      else if (data) void pieces().then(close, fail);
      else close();
    };
    const pieces = async () => {
      for (let at = 0; at < data!.length; at += PIECE) {
        await new Promise<void>((ok, bad) => sock.write(data!.subarray(at, at + PIECE), (e) => (e ? bad(e) : ok())));
        timer.refresh();
      }
    };
    sock.on('connect', send);
    sock.on('data', (part) => {
      said += part.toString();
      line += part.toString();
      for (let end = line.indexOf('\n'); end >= 0; end = line.indexOf('\n')) {
        const one = line.slice(0, end).trim().toLowerCase();
        line = line.slice(end + 1);
        if (one === 'ok') send();
      }
    });
    sock.on('error', (e) => { clearTimeout(timer); fail(e); });
    sock.on('close', () => { clearTimeout(timer); done(said); });
  });
}

async function byLines(host: string, file: string, start: boolean): Promise<void> {
  const raw = readFileSync(file);
  const name = printerName(file, false);
  // M640: the profile of the 5M Pro has the G-code flavour "klipper".
  console.log(await talk(host, LINES_PORT, ['~M601 S1\r\n', '~M115\r\n', '~M640\r\n', '~M119\r\n']));
  console.log(await talk(host, LINES_PORT, [`~M28 ${raw.length} 0:/user/${name}`], raw));
  await Bun.sleep(BEFORE_SAVE_MS);
  console.log(await talk(host, LINES_PORT, ['~M29\r\n']));
  if (start) console.log(await talk(host, LINES_PORT, [`~M23 0:/user/${name}`]));
}

/** OrcaSlicer sends with libcurl, so curl makes the same request. Headers go through stdin: they hold the check code. */
async function curl(args: readonly string[], headers: readonly string[] = []): Promise<string> {
  const p = Bun.spawn(['curl', '-sS', '--fail-with-body', '-m', String(UPLOAD_S), '-A', 'OrcaSlicer/2.5.4', '-H', 'Expect:', '-H', '@-', ...args], {
    stdin: Buffer.from(headers.map((h) => `${h}\n`).join('')), stdout: 'pipe', stderr: 'inherit',
  });
  const body = await new Response(p.stdout).text();
  if (await p.exited !== 0) throw new Error(`curl ended with ${p.exitCode}: ${body}`);
  console.log(body);
  return body;
}

function accept(body: string): void {
  const answer = JSON.parse(body) as { code?: number; message?: string };
  if (answer.code !== undefined && answer.code !== 0) throw new Error(`error ${answer.code}: ${answer.message}`);
}

async function byHttp(host: string, file: string, start: boolean): Promise<void> {
  const [serialNumber, checkCode] = [process.env['PRINTER_SERIAL'], process.env['PRINTER_CODE']];
  if (!serialNumber || !checkCode) throw new Error('PRINTER_SERIAL and PRINTER_CODE are not set');
  const answer = await fetch(`http://${host}:${HTTP_PORT}/detail`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ checkCode, serialNumber }), signal: AbortSignal.timeout(ANSWER_MS),
  });
  accept(await answer.text());
  accept(await curl(['-F', `gcodeFile=@${JSON.stringify(file)};filename=${JSON.stringify(printerName(file, true))}`, `http://${host}:${HTTP_PORT}/uploadGcode`], [
    `serialNumber: ${serialNumber}`, `checkCode: ${checkCode}`, `fileSize: ${readFileSync(file).length}`, `printNow: ${start}`,
    'levelingBeforePrint: false', 'flowCalibration: false', 'firstLayerInspection: false', 'timeLapseVideo: false', 'useMatlStation: false',
    'gcodeToolCnt: 1', `materialMappings: ${btoa('[]')}`,
  ]));
}

async function byOcto(host: string, file: string, start: boolean): Promise<void> {
  const version = JSON.parse(await curl([`http://${host}/api/version`])) as { api?: string; text?: string };
  console.log(`${version.text}, interface ${version.api}`);
  const form = ['-F', `print=${start};type=multipart/form-data`, '-F', 'path=;type=multipart/form-data'];
  await curl([...form, '-F', `file=@${JSON.stringify(file)};filename=${JSON.stringify(basename(file))}`, `http://${host}/api/files/local`]);
}

async function byMoonraker(host: string, file: string, start: boolean): Promise<void> {
  const info = JSON.parse(await curl([`http://${host}/server/info`])) as { result?: { klippy_state?: string } };
  if (!info.result?.klippy_state) throw new Error('not Moonraker');
  const answer = JSON.parse(await curl(['-F', 'root=gcodes;type=multipart/form-data', '-F', `print=${start};type=multipart/form-data`,
    '-F', `file=@${JSON.stringify(file)};filename=${JSON.stringify(basename(file))}`, `http://${host}/server/files/upload`])) as { item?: { path?: string }; print_started?: boolean; print_queued?: boolean };
  if (!start || answer.print_started || answer.print_queued) return;
  await curl(['--json', JSON.stringify({ filename: answer.item?.path ?? basename(file) }), `http://${host}/printer/print/start`]);
}

if (import.meta.main) {
  const { positionals: [how, host, file], values } = parseArgs({ allowPositionals: true, options: { start: { type: 'boolean', default: false } } });
  const ways = { lines: byLines, http: byHttp, octo: byOcto, moonraker: byMoonraker };
  if (!how || !(how in ways) || !host || !file) {
    console.error('Usage: slicer-client.ts lines|http|octo|moonraker HOST FILE.gcode [--start]');
    process.exit(2);
  }
  try {
    await ways[how as keyof typeof ways](host, file, values.start);
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
