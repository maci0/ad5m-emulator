// Test page of a start: the machine of the page and its panel, with stand-ins
// for the files of the emulator. ?case= names a server behaviour in
// vite.config.ts, ?run= a word for this test. The disk is empty, so a start
// that has its files ends with words about the disk.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../../web/src/styles/tokens.css';
import '../../../web/src/styles/base.css';
import { BootView } from '../../../web/src/ui/boot';
import { BrowserMachine, machineMaker } from '../../../web/src/ui/machine';

const query = new URLSearchParams(location.search);
const said = document.createElement('p');
said.id = 'said';
const view = { attachLive: () => {}, liveRate: () => null, report: (why: string) => { said.textContent = why; } };
const machine = new BrowserMachine(view, machineMaker(`./vm/${query.get('case')}/${query.get('run')}/`, () => Promise.reject(new Error('no picture')), () => null));
const boot = new BootView(machine);
/** Words that were up for a moment too. */
const words: string[] = [];
(window as unknown as { words: string[] }).words = words;
machine.onChange = () => {
  boot.update();
  const now = boot.list.innerText;
  if (now !== '' && now !== words.at(-1)) words.push(now);
};
document.getElementById('app')!.append(boot.notice, boot.list, said);
void machine.start({ kind: 'blob', blob: new Blob([new Uint8Array(1 << 20)]) });
