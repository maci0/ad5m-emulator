// A TwinBackend is one source of printer state. The scene and every panel
// read only this interface, so live WASM, native QEMU over WebSocket, a
// recorded trace and the synthetic simulator are interchangeable.

export type BackendKind = 'wasm' | 'native' | 'replay' | 'synthetic';

export type BackendStatus =
  | { phase: 'idle' }
  | { phase: 'loading'; label: string; done: number; total: number }
  | { phase: 'running' }
  | { phase: 'paused' }
  | { phase: 'error'; message: string };

/** What the registers of the processor and the eMMC select, not what a menu says. */
export interface TwinHardware {
  /** Clock of the two Cortex-A7. */
  readonly cpuKhz: number;
  /** Clock on the bus of the eMMC, 0 while it is off. */
  readonly emmcKhz: number;
  /** Ad5mEmmcMode from twin_state.h. */
  readonly emmcMode: number;
  /** What the thermal sensor of the processor measures. */
  readonly socC: number;
}

export interface TwinSnapshot {
  readonly bootStage: number;
  readonly vtimeNs: bigint;
  /** Virtual seconds per wall-clock second, smoothed over 1 s. */
  readonly timeRatio: number;

  readonly motorSteps: readonly [number, number, number, number];
  readonly motorStepHz: readonly [number, number, number, number];
  readonly motorCurrentA: readonly [number, number, number, number];
  readonly motorEnabled: number;
  readonly motorStalled: number;

  /** Nozzle position in Klipper coordinates, mm. X and Y are -125..125. */
  readonly pos: readonly [x: number, y: number, z: number];
  readonly filamentMm: number;

  readonly temp: { hotend: number; bed: number; chamber: number; ambient: number };
  readonly duty: { hotend: number; bed: number };
  readonly powerW: number;
  readonly fan: {
    part: number; heatbreak: number; chamber: number;
    internal: number; external: number; pcb: number;
  };
  readonly ledChamber: number;
  readonly lcdBacklight: number;
  readonly servoDeg: number;
  readonly weightG: number;
  readonly tvocPpm: number;
  readonly accelG: readonly [number, number, number];
  readonly buzzerHz: number;

  /** Ad5mInput and Ad5mFault bitmasks from twin_state.h. */
  readonly inputs: number;
  readonly faults: number;
  readonly fbSeq: number;
  readonly depDropped: number;
  /** Null: the source does not say it, as earlier emulators and their recordings. */
  readonly hardware: TwinHardware | null;
}

/** Struct-of-arrays view; valid only during the callback. */
export interface DepositionBatch {
  readonly count: number;
  /** x, y, z, e_mm, dt_s, temp_c per record. */
  readonly f32: Float32Array;
  /** flags | fan << 16 per record. */
  readonly meta: Uint32Array;
}

export interface UartEvent { vtimeUs: number; port: number; dir: 0 | 1; byte: number }
export interface MmioEvent {
  vtimeUs: number; addr: number; value: number;
  core: number; isWrite: boolean; size: number; region: number;
}
export interface MmioRegion { name: string; base: number; size: number; core: number; stub: boolean }

export type TwinCommand =
  | { op: 'touch'; x: number; y: number; down: boolean }
  | { op: 'fault'; bit: number; on: boolean }
  | { op: 'input'; bit: number; active: boolean }
  | { op: 'ambient'; celsius: number }
  | { op: 'bedTilt'; xMm: number; yMm: number }
  | { op: 'mmioTrace'; coreMask: number }
  /** The mains switch, off and on. The disk, the plastic and all positions stay. */
  | { op: 'reset' };

export interface TwinBackend {
  readonly kind: BackendKind;
  status(): BackendStatus;
  onStatus(fn: (s: BackendStatus) => void): () => void;
  start(): Promise<void>;
  pause(): void;
  resume(): void;
  dispose(): void;

  /** Latest consistent snapshot, or null before the machine is created. */
  snapshot(): TwinSnapshot | null;
  /** Why the machine stands still though nobody paused it, as a sentence for the visitor, or null. */
  waits?(): string | null;
  /** 800x480 RGBA8, reused between calls; compare fbSeq before uploading. */
  framebuffer(): Uint8ClampedArray | null;

  onDeposition(fn: (batch: DepositionBatch) => void): () => void;
  onUart(fn: (events: readonly UartEvent[]) => void): () => void;
  onMmio(fn: (events: readonly MmioEvent[]) => void): () => void;
  onConsole(fn: (bytes: Uint8Array) => void): () => void;

  mmioRegions(): readonly MmioRegion[];
  /** Interleaved reads, writes per region index. */
  mmioCounts(): Uint32Array | null;
  /** 4096 buckets of 32 KiB. */
  dramHeat(): Uint8Array | null;

  send(cmd: TwinCommand): void;
  consoleInput(bytes: Uint8Array): void;
}
