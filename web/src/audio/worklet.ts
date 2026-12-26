// The sound engine on the browser's audio thread.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Engine, type Frame } from './engine';

// The scope of an AudioWorklet is not in TypeScript's libraries.
declare const sampleRate: number;
declare function registerProcessor(name: string, processor: new () => Processor): void;
declare const AudioWorkletProcessor: new () => { readonly port: MessagePort };

class Processor extends AudioWorkletProcessor {
  private readonly engine = new Engine(sampleRate);

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<Frame>) => this.engine.tell(e.data);
  }

  process(_in: Float32Array[][], out: Float32Array[][]): boolean {
    const [left, right] = out[0]!;
    if (left && right) this.engine.render(left, right);
    return true;
  }
}

registerProcessor('printer', Processor);
