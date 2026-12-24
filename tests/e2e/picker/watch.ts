// Test page of the header and the start panel while a machine starts. The
// machine is a stand-in: the simulated run at the boot stage that the test sets
// with stage(). With ?off it is a saved printer that has switched itself off,
// with ?choose the visitor starts one, which switchOff() switches off.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../../web/src/styles/tokens.css';
import '../../../web/src/styles/base.css';
import { Ad5mBootStage, Ad5mInput } from '../../../web/src/twin/layout.gen';
import { OpeningView } from '../../../web/src/twin/opening';
import { SyntheticBackend } from '../../../web/src/twin/synthetic';
import { BrowserMachine, type Machine, type Made } from '../../../web/src/ui/machine';
import { SourceBar } from '../../../web/src/ui/source';

let off = location.search === '?off';
let bootStage: number = off ? Ad5mBootStage.AD5M_STAGE_OFF : Ad5mBootStage.AD5M_STAGE_KERNEL;
const run = new SyntheticBackend();
const machine = Object.assign(run, {
  snapshot: () => {
    const s = SyntheticBackend.prototype.snapshot.call(run);
    return s && { ...s, bootStage, inputs: off ? s.inputs | Ad5mInput.AD5M_IN_SWITCHED_OFF : s.inputs };
  },
  retryDisk: () => {}, releaseDisk: () => {}, resume: () => {}, dispose: async () => SyntheticBackend.prototype.dispose.call(run),
}) as unknown as Machine;
const made: Made = {
  machine, restored: off, plastic: null,
  read: () => Promise.reject(new Error('stand-in')), keep: () => Promise.reject(new Error('stand-in')),
  disk: { id: 'd', recipe: null, stores: false, shared: false, startedOnce: null, forgeX: undefined, software: undefined, bytes: 0, full: false, onChange: null },
  run: { startTime: 0, history: () => [], digest: () => Promise.reject(new Error('stand-in')), repeated: null },
};

const el = (id: string) => document.getElementById(id)!;
const view = new OpeningView('none');
const browser = new BrowserMachine(view, { make: async () => made, build: async () => 'stand-in' });
const source = new SourceBar(view, el('source'), el('transport'), el('start'), false, browser);
view.onState((s) => source.changed(s));
Object.assign(window, { stage: (s: number) => { bootStage = s; }, switchOff: () => { off = true; bootStage = Ad5mBootStage.AD5M_STAGE_OFF; } });
// The page asks for the state in every frame, which brings a machine that is shown.
setInterval(() => view.snapshot(), 100);
void view.start();
if (location.search !== '?choose') void browser.start({ kind: 'blob', blob: new Blob([new Uint8Array(1 << 20)]) }, off);
