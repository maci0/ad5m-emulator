// The sound of the printer, made in the browser from the reported state and
// placed where the parts are. Off until the visitor turns it on.
// SPDX-License-Identifier: GPL-2.0-or-later

import { type PerspectiveCamera, Vector3 } from 'three';
import { FAN_RPM } from '../scene/dims';
import type { TwinSnapshot } from '../twin/backend';
import { fan, headSpeed, motion, stepper, type Voice } from './voices';

type FanName = keyof typeof FAN_RPM;
/** Part of the model, blades (counted on photos where visible, else typical) and loudness. */
const FANS: Record<FanName, [part: string, blades: number, size: number]> = {
  part: ['part_fan_rotor', 11, 0.5],
  heatbreak: ['hb_rotor', 7, 0.12],
  chamber: ['chamber_rotor', 7, 0.3],
  internal: ['internal_rotor', 7, 0.3],
  external: ['external_rotor', 7, 0.3],
  supply: ['psu_rotor', 7, 0.1],
};
const MOTORS = ['pulley_a', 'pulley_b', 'zmotor_pulley', 'e_shaft'] as const;
/** Seconds in which a changed pitch or loudness settles. */
const GLIDE = 0.03;

interface Placed {
  part: string;
  out: PannerNode;
}
interface Tone extends Placed {
  osc: OscillatorNode | null;
  band: BiquadFilterNode | null;
  gain: GainNode;
}

export class Sound {
  on = false;
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private noise!: AudioBuffer;
  private readonly placed: Placed[] = [];
  private motors: Tone[] = [];
  private readonly fans = new Map<FanName, Tone>();
  private belts!: Tone;
  private buzzer!: Tone;
  private servo: number | null = null;
  private heating: boolean | null = null;
  private readonly at = new Vector3();
  private readonly dir = new Vector3();

  constructor(private readonly place: (part: string, out: Vector3) => Vector3) {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) void this.ctx?.suspend();
      else if (this.on) void this.ctx?.resume();
    });
  }

  /** Call from a click: browsers start sound only then. */
  toggle(on: boolean): void {
    this.on = on;
    // What switched while it was silent is not heard afterwards.
    this.servo = this.heating = null;
    if (on) {
      if (!this.ctx) this.build();
      void this.ctx!.resume();
    } else void this.ctx?.suspend();
  }

  private build(): void {
    const c = new AudioContext();
    this.ctx = c;
    this.master = new GainNode(c, { gain: 0 });
    this.master.connect(new DynamicsCompressorNode(c, { threshold: -18, ratio: 6 })).connect(c.destination);
    this.noise = new AudioBuffer({ length: c.sampleRate * 2, sampleRate: c.sampleRate });
    const n = this.noise.getChannelData(0);
    for (let i = 0; i < n.length; i++) n[i] = Math.random() * 2 - 1;
    // Field turn, half steps of it, and the full steps as the 4th and 8th partial.
    const real = new Float32Array(9);
    const coil = new PeriodicWave(c, { real, imag: new Float32Array([0, 0.7, 0.35, 0.1, 1, 0.08, 0.12, 0.05, 0.4]) });
    this.motors = MOTORS.map((part) => this.tone(part, coil, null));
    for (const [name, [part]] of Object.entries(FANS) as [FanName, (typeof FANS)[FanName]][]) this.fans.set(name, this.tone(part, 'sine', 0.7));
    this.belts = this.tone('toolhead', null, 0.6);
    this.buzzer = this.tone('mainboard', 'square', null);
  }

  private panner(part: string): PannerNode {
    const out = new PannerNode(this.ctx!, { panningModel: 'equalpower', distanceModel: 'inverse', refDistance: 0.5, rolloffFactor: 0.8 });
    out.connect(this.master);
    this.placed.push({ part, out });
    return out;
  }

  /** A pitched part, a noisy part (`q` of its band), or both, at one place. */
  private tone(part: string, wave: PeriodicWave | OscillatorType | null, q: number | null): Tone {
    const c = this.ctx!;
    const out = this.panner(part);
    const gain = new GainNode(c, { gain: 0 });
    gain.connect(out);
    let osc: OscillatorNode | null = null;
    if (wave !== null) {
      osc = wave instanceof PeriodicWave ? new OscillatorNode(c, { periodicWave: wave }) : new OscillatorNode(c, { type: wave });
      osc.connect(new GainNode(c, { gain: q === null ? 0.5 : 0.12 })).connect(gain);
      osc.start();
    }
    let band: BiquadFilterNode | null = null;
    if (q !== null) {
      band = new BiquadFilterNode(c, { type: 'bandpass', Q: q });
      const src = new AudioBufferSourceNode(c, { buffer: this.noise, loop: true });
      src.connect(band).connect(gain);
      // Each starts elsewhere in the noise, so two fans do not add up to one.
      src.start(0, this.placed.length * 0.23);
    }
    return { part, out, osc, band, gain };
  }

  private set(t: Tone, v: Voice): void {
    const now = this.ctx!.currentTime;
    t.gain.gain.setTargetAtTime(v.gain, now, GLIDE);
    if (v.hz <= 0) return;
    t.osc?.frequency.setTargetAtTime(v.hz, now, GLIDE);
    t.band?.frequency.setTargetAtTime(Math.min(9000, v.hz * (t.osc ? 2.2 : 1)), now, GLIDE);
  }

  /** A mechanical click: a dull knock and a short burst of noise. */
  private click(part: string, level: number, pitch: number, after = 0): void {
    const c = this.ctx!;
    const t = c.currentTime + after;
    const p = this.place(part, this.at);
    const out = new PannerNode(c, { panningModel: 'equalpower', refDistance: 0.5, positionX: p.x / 1000, positionY: p.y / 1000, positionZ: p.z / 1000 });
    out.connect(this.master);
    const hit = (node: AudioScheduledSourceNode, via: AudioNode | null, g: number, decay: number) => {
      const env = new GainNode(c, { gain: 0 });
      env.gain.setValueAtTime(g, t);
      env.gain.exponentialRampToValueAtTime(1e-4, t + decay);
      (via ? node.connect(via) : node).connect(env).connect(out);
      node.start(t);
      node.stop(t + decay);
      node.onended = () => env.disconnect();
    };
    hit(new AudioBufferSourceNode(c, { buffer: this.noise }), new BiquadFilterNode(c, { type: 'bandpass', frequency: pitch * 9, Q: 1.2 }), level, 0.018);
    hit(new OscillatorNode(c, { frequency: pitch }), null, level * 0.6, 0.04);
    setTimeout(() => out.disconnect(), (after + 0.2) * 1000);
  }

  /** Once per animation frame; `running` is false while the machine's clock stands. */
  update(s: TwinSnapshot, running: boolean, camera: PerspectiveCamera): void {
    const c = this.ctx;
    if (!this.on || !c || c.state !== 'running') return;
    this.master.gain.setTargetAtTime(running ? 1.2 : 0, c.currentTime, 0.06);
    this.listen(camera);
    for (const { part, out } of this.placed) {
      const p = this.place(part, this.at);
      out.positionX.value = p.x / 1000;
      out.positionY.value = p.y / 1000;
      out.positionZ.value = p.z / 1000;
    }
    this.motors.forEach((m, i) => this.set(m, stepper(s.motorStepHz[i]!, s.motorEnabled & (1 << i) ? s.motorCurrentA[i]! : 0, (s.motorStalled & (1 << i)) !== 0)));
    for (const [name, t] of this.fans) {
      const [, blades, size] = FANS[name];
      this.set(t, fan(name === 'supply' ? 0.4 : s.fan[name], FAN_RPM[name], blades, size));
    }
    this.set(this.belts, motion(headSpeed(s.motorStepHz[0], s.motorStepHz[1])));
    this.set(this.buzzer, { hz: s.buzzerHz, gain: s.buzzerHz > 20 ? 0.12 : 0 });
    // The servo of the levelling probe runs to its new place and stops with a click.
    if (this.servo !== null && Math.abs(s.servoDeg - this.servo) > 2) {
      const steps = Math.min(8, Math.ceil(Math.abs(s.servoDeg - this.servo) / 12));
      for (let i = 0; i < steps; i++) this.click('servo_horn', 0.12, 260, i * 0.022);
      this.click('servo_horn', 0.4, 210, steps * 0.022 + 0.02);
      this.servo = s.servoDeg;
    }
    this.servo ??= s.servoDeg;
    // The bed is assumed to be switched by a relay that stays on while it regulates.
    const heating = this.heating ? s.duty.bed > 0.002 : s.duty.bed > 0.05;
    if (this.heating !== null && heating !== this.heating) this.click('mainboard', 0.5, 160);
    this.heating = heating;
  }

  private listen(camera: PerspectiveCamera): void {
    const l = this.ctx!.listener;
    const p = camera.getWorldPosition(this.at).divideScalar(1000);
    const f = camera.getWorldDirection(this.dir);
    if (l.positionX as AudioParam | undefined) {
      l.positionX.value = p.x;
      l.positionY.value = p.y;
      l.positionZ.value = p.z;
      l.forwardX.value = f.x;
      l.forwardY.value = f.y;
      l.forwardZ.value = f.z;
    } else {
      // Firefox has only the older calls.
      l.setPosition(p.x, p.y, p.z);
      l.setOrientation(f.x, f.y, f.z, 0, 1, 0);
    }
  }
}
