// Test page of the header and the start panel while a machine starts. The
// machine is a stand-in: the simulated run at the boot stage that the test sets
// with stage(). With ?off it is a saved printer that has switched itself off,
// with ?choose the visitor starts one, which switchOff() switches off. With
// ?link or ?choose-link it repeats the run of a link, which end() ends. stop()
// ends the emulator.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../../web/src/styles/tokens.css';
import '../../../web/src/styles/base.css';
import type { BackendStatus } from '../../../web/src/twin/backend';
import { Ad5mBootStage, Ad5mInput } from '../../../web/src/twin/layout.gen';
import { OpeningView } from '../../../web/src/twin/opening';
import { SyntheticBackend } from '../../../web/src/twin/synthetic';
import type { StateDigest } from '../../../web/src/twin/wasm-backend';
import { BrowserMachine, type Machine, type Made, type SharedRun } from '../../../web/src/ui/machine';
import { SourceBar } from '../../../web/src/ui/source';

let off = location.search === '?off';
const link = location.search.endsWith('link');
let bootStage: number = off ? Ad5mBootStage.AD5M_STAGE_OFF : Ad5mBootStage.AD5M_STAGE_KERNEL;
const run = new SyntheticBackend();
const repeated = Promise.withResolvers<StateDigest>();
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
  run: { startTime: 0, direct: false, history: () => [], digest: () => Promise.reject(new Error('stand-in')), repeated: link ? repeated.promise : null },
};

const el = (id: string) => document.getElementById(id)!;
const view = new OpeningView('none');
const browser = new BrowserMachine(view, { make: async () => made, build: async () => 'stand-in' });
const source = new SourceBar(view, el('source'), el('transport'), el('start'), false, browser, null, { dir: '', filament: { get: () => '#ffffff', set: () => {} } });
view.onState((s) => source.changed(s));
Object.assign(window, { stage: (s: number) => { bootStage = s; }, switchOff: () => { off = true; bootStage = Ad5mBootStage.AD5M_STAGE_OFF; },
  end: (digest: string) => repeated.resolve({ at: 1n, digest }), stop: (message: string) => (run as unknown as { setStatus(s: BackendStatus): void }).setStatus({ phase: 'error', message }), note: () => source.note()?.text ?? null });
/** Its digest is 'd'. */
const SHARED: SharedRun = { machine: '0'.repeat(12), recipe: '0'.repeat(12), version: '5.2.0', startTime: 0, inputs: [], until: 60_000_000_000n, digest: 'd', filament: '#ffffff', direct: false, dir: '', current: true };
// The page asks for the state in every frame, which brings a machine that is shown.
setInterval(() => view.snapshot(), 100);
void view.start();
const start = browser.start.bind(browser);
if (link) browser.start = (disk) => start(disk, false, null, SHARED);
if (!location.search.startsWith('?choose')) void browser.start({ kind: 'blob', blob: new Blob([new Uint8Array(1 << 20)]) }, off);
