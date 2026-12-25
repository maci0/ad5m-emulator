// Test page of a start: the machine of the page and its panel, with stand-ins
// for the files of the emulator. ?case= names a server behaviour in
// vite.config.ts, ?run= a word for this test. The disk is empty, so a start
// that has its files ends with words about the disk. Only the case "stands"
// has a machine: of the page too, with a stand-in for QEMU that stops.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../../web/src/styles/tokens.css';
import '../../../web/src/styles/base.css';
import { BootView } from '../../../web/src/ui/boot';
import { BrowserMachine, type Machine, type Maker, machineMaker } from '../../../web/src/ui/machine';
import { WasmBackend } from '../../../web/src/twin/wasm-backend';
import { lockDisk } from '../../../web/src/vm/disk-store';

const query = new URLSearchParams(location.search);
const said = document.createElement('p');
said.id = 'said';
const view = { attachLive: () => {}, liveRate: () => null, report: (why: string) => { said.textContent = why; } };
const directory = `./vm/${query.get('case')}/${query.get('run')}/`;
const DISK = { id: 'stands', size: 1 << 20, kept: null };
/** What the stand-in for QEMU says. */
const lines: string[] = [];
const standing: Maker = {
  build: async () => 'stand-in',
  async make(disk) {
    // As vm/stored-machine.ts and machineMaker() do it.
    const free = await lockDisk(DISK.id);
    const machine: Machine = new WasmBackend({ moduleUrl: `${directory}qemu-system-arm.js`, args: [], disk, store: DISK, onLog: (line) => { lines.push(line); } });
    const end = machine.dispose.bind(machine);
    machine.dispose = async () => {
      await end();
      free();
    };
    return {
      machine, restored: false, plastic: null, read: () => Promise.reject(new Error('unused')), keep: () => Promise.reject(new Error('unused')),
      disk: { id: DISK.id, recipe: 'r', stores: true, shared: false, startedOnce: null, forgeX: undefined, software: undefined, bytes: 0, full: false, onChange: null },
      run: { startTime: 0, direct: true, history: () => [], digest: () => Promise.reject(new Error('unused')), repeated: null },
    };
  },
};
const machine = new BrowserMachine(view, query.get('case') === 'stands' ? standing : machineMaker(directory, () => Promise.reject(new Error('no picture')), () => null));
const boot = new BootView(machine);
/** Words that were up for a moment too. */
const words: string[] = [];
(window as unknown as { words: string[] }).words = words;
Object.assign(window, { lines });
machine.onChange = () => {
  boot.update();
  const now = boot.list.innerText;
  if (now !== '' && now !== words.at(-1)) words.push(now);
};
document.getElementById('app')!.append(boot.notice, boot.stands, boot.list, said);
const start = () => machine.start({ kind: 'blob', blob: new Blob([new Uint8Array(1 << 20)]) });
// On the page the new start comes with a new page. Here the end alone has to give the disk back.
boot.onAgain = () => void machine.stop().then(() => { said.textContent = 'ended'; }).then(start);
void start();
