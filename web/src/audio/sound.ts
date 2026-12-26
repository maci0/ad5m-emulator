// The sound of the printer: tells the engine on the audio thread what the
// machine does, once per picture, and from where it is heard. Off until the
// visitor turns it on; then nothing of it is loaded.
// SPDX-License-Identifier: GPL-2.0-or-later

import { type PerspectiveCamera, Vector3 } from 'three';
import type { TwinSnapshot } from '../twin/backend';
import { type Frame, PLACES } from './engine';
import { Moves, type PathRecords } from './moves';
import { heard, state, Watch } from './watch';
import worklet from './worklet.ts?worker&url';

export class Sound {
  on = false;
  private ctx: AudioContext | null = null;
  private engine: AudioWorkletNode | null = null;
  private readonly moves = new Moves();
  private pieces: Float64Array[] = [];
  private watch = new Watch();
  private jump = true;
  private readonly at = new Vector3();
  private readonly ear = new Vector3();
  private readonly right = new Vector3();

  /** `failed` is called when this browser cannot play it: the switch goes back. */
  constructor(
    private readonly place: (part: string, out: Vector3) => Vector3,
    private readonly failed: () => void,
  ) {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) void this.ctx?.suspend();
      else if (this.on) void this.ctx?.resume();
    });
  }

  /** Call from a click: browsers start sound only then. */
  toggle(on: boolean): void {
    this.on = on;
    this.forget();
    if (!on) {
      void this.ctx?.suspend();
      return;
    }
    if (this.ctx) {
      void this.ctx.resume();
      return;
    }
    this.build().catch(() => {
      // No AudioWorklet, or the site has changed under an open page.
      void this.ctx?.close();
      this.ctx = this.engine = null;
      this.on = false;
      this.failed();
    });
  }

  private async build(): Promise<void> {
    const c = new AudioContext({ latencyHint: 'playback' });
    this.ctx = c;
    await c.audioWorklet.addModule(worklet);
    this.engine = new AudioWorkletNode(c, 'printer', { numberOfInputs: 0, outputChannelCount: [2] });
    this.engine.connect(c.destination);
    if (this.on && !document.hidden) await c.resume();
  }

  /** What comes next does not continue what was. */
  forget(): void {
    this.moves.reset();
    this.pieces = [];
    this.watch = new Watch();
    this.jump = true;
  }

  /** Records of the nozzle's path that ended up to machine time `now` in s. */
  records(r: PathRecords, now: number): void {
    if (this.on) this.pieces.push(this.moves.add(r, now));
  }

  /**
   * Once per picture that shows machine time `now`. `running` is false while
   * the machine's clock stands, `present` while an earlier layer is shown.
   */
  update(s: TwinSnapshot, now: number, running: boolean, present: boolean, camera: PerspectiveCamera): void {
    if (!this.on || !this.engine || this.ctx?.state !== 'running') {
      if (this.on) this.forget();
      return;
    }
    this.pieces.push(this.moves.add(null, Number(s.vtimeNs) / 1e9));
    const moves = new Float64Array(this.pieces.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of this.pieces) {
      moves.set(p, o);
      o += p.length;
    }
    this.pieces = [];
    camera.getWorldPosition(this.ear).divideScalar(1000);
    this.right.setFromMatrixColumn(camera.matrixWorld, 0);
    const pan = new Float32Array(PLACES.length * 2);
    PLACES.forEach((part, i) => pan.set(heard(this.place(part, this.at).divideScalar(1000), this.ear, this.right), i * 2));
    const frame: Frame = {
      now, rate: s.timeRatio, until: this.moves.until, moves, happenings: this.watch.look(s), running, present, jump: this.jump, pan, ...state(s),
    };
    this.jump = false;
    this.engine.port.postMessage(frame, [moves.buffer, pan.buffer]);
  }
}
