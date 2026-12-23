// State of the firmware source picker, without any DOM. The view renders
// `state()` after every change and calls the actions.
// SPDX-License-Identifier: GPL-2.0-or-later

import { LocalImageError, openLocalImage, planLocalImage, removeStaleCopies, type LocalImage } from "./local-image";
import { createOtaReader, OtaUnavailableError, sha256Hex, type OtaReader, type OtaReaderOptions, type OtaSource, type RecipeOta } from "./ota-source";
import { openPackageStore, type PackageStore } from "./package-store";
import type { PickedDisk } from "./recipe-disk";
import type { DiskRecipe } from "./resolver";

export type Way = "official" | "package" | "image";

export interface FirmwareRef {
  /** For example "5.2.0". The first of the list is preselected. */
  version: string;
  /** URL of recipe.json; base.pack lies next to it. */
  recipeUrl: string;
}

export interface Firmware {
  version: string;
  packUrl: string;
  recipe: DiskRecipe;
}

export type PickerState =
  | { phase: "loading" }
  /** The page has no live machine. */
  | { phase: "unavailable" }
  | { phase: "choose"; error: string | null }
  | { phase: "connect"; version: string }
  | { phase: "download"; version: string; source: OtaSource; vendorRefused: boolean; done: number; total: number }
  | { phase: "check"; way: Way; done: number; total: number }
  | { phase: "confirm"; needed: number; free: number | undefined }
  | { phase: "unpack"; done: number; total: number }
  /** `source`: where downloaded parts came from, null if there were none. */
  | { phase: "ready"; way: Way; version: string | null; source: OtaSource | null; reused: boolean; keep: KeepResult };

/** What became of the wish to keep the package. */
export type KeepResult = "not-asked" | "kept" | "failed";

/** Why the official firmware can or cannot be offered. `failed`: a recipe exists but could not be read. */
export type PackState = "ready" | "none" | "failed";

export interface StoredPackage {
  version: string;
  /** Bytes of this version that are stored. */
  bytes: number;
  total: number;
}

export interface PickerOptions {
  /** The page can run the live machine. Without it nothing is offered. */
  machineAvailable: boolean;
  /** Empty until a publishable base pack exists. */
  firmware: readonly FirmwareRef[];
  /** Size of the emulator, which a start loads beside the disk. Without it the page names no number for both. */
  machineBytes?: number | undefined;
  /** Accept recipes marked local_only. Never set it in a public build. */
  allowLocalOnly?: boolean;
  /** The source is complete and checked: start the machine. */
  onDisk: (disk: PickedDisk) => void;
  /** Stop the machine. The disk is deleted when the returned promise settles. */
  onRelease?: () => void | Promise<void>;
  /** Whether what this machine writes to its disk outlasts the page. It does without an answer. */
  keeps?: () => boolean;
}

/** Replaced in tests. */
export interface PickerDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  createReader: (ota: RecipeOta, options: OtaReaderOptions) => OtaReader;
  planImage: typeof planLocalImage;
  openImage: typeof openLocalImage;
  removeStale: () => Promise<void>;
  openStore: () => Promise<PackageStore | null>;
}

export interface Picker {
  state(): PickerState;
  firmware(): readonly Firmware[];
  packs(): PackState;
  /** False in a browser or window that keeps nothing. */
  canKeep(): boolean;
  /** The version with the most stored bytes, or null. */
  stored(): StoredPackage | null;
  /** Stored bytes that a download of this version would reuse. */
  storedBytes(version: string): number;
  /** Deletes the stored package. */
  forget(): Promise<void>;
  subscribe(listener: (state: PickerState) => void): () => void;
  /** Reads the recipes. Also the "try again" action. */
  load(): Promise<void>;
  /**
   * Uses stored chunks. `keep` stores the others and drops other versions.
   * A reference is for a disk that is not among those on offer.
   */
  download(which: string | FirmwareRef, keep: boolean): Promise<void>;
  openPackage(file: Blob): Promise<void>;
  openImage(file: Blob): Promise<void>;
  /** Unpacks the .gz whose needs are on show. */
  confirm(): Promise<void>;
  cancel(): void;
  /** Gives the current disk back and returns to the choice. */
  change(): Promise<void>;
  dispose(): Promise<void>;
}

/** FlashForge's server normally refuses at once; do not wait for a slow one. */
const VENDOR_PROBE_MS = 1500;
const PARALLEL_READS = 4;

const defaults: PickerDeps = {
  fetch: (url, init) => fetch(url, init),
  createReader: createOtaReader,
  planImage: planLocalImage,
  openImage: openLocalImage,
  removeStale: () => removeStaleCopies(),
  openStore: openPackageStore,
};

/** A reason written for the visitor. */
class Refusal extends Error {}

export function createPicker(options: PickerOptions, replaced: Partial<PickerDeps> = {}): Picker {
  const deps = { ...defaults, ...replaced };
  const listeners = new Set<(state: PickerState) => void>();
  let state: PickerState = { phase: "loading" };
  let firmware: Firmware[] = [];
  let task: AbortController | null = null;
  let image: LocalImage | null = null;
  let waiting: Blob | null = null;
  let packs: PackState = "none";
  let store: PackageStore | null = null;
  let held = new Set<string>();

  function set(next: PickerState): void {
    state = next;
    for (const listener of listeners) listener(state);
  }

  /** Runs one attempt. A later action aborts it, and its late results are dropped. */
  async function attempt(run: (signal: AbortSignal, show: (next: PickerState) => void) => Promise<void>): Promise<void> {
    task?.abort();
    const mine = new AbortController();
    task = mine;
    waiting = null;
    try {
      await run(mine.signal, (next) => {
        mine.signal.throwIfAborted();
        set(next);
      });
    } catch (e) {
      if (mine.signal.aborted) {
        // Cancelled: chunks stored until now belong to the choice.
        await readHeld();
        if (task === null && state.phase === "choose") set(state);
        return;
      }
      mine.abort(); // ends the reads that still run beside the failed one
      await readHeld();
      if (task !== mine) return;
      set({ phase: "choose", error: describe(e) });
    } finally {
      if (task === mine) task = null;
    }
  }

  /** Reads what is stored. A store that fails counts as empty. */
  async function readHeld(): Promise<void> {
    held = new Set(await store?.list().catch(() => []));
  }

  /** Deletes every stored chunk that is not in `wanted`. */
  async function prune(wanted: ReadonlySet<string>): Promise<void> {
    const old = [...held].filter((sha) => !wanted.has(sha));
    if (old.length > 0) await store?.remove(old).catch(() => undefined);
    await readHeld();
  }

  function storedBytes(version: string): number {
    const ota = firmware.find((f) => f.version === version)?.recipe.ota;
    if (!ota) return 0;
    return ota.chunks.reduce((sum, sha, i) => sum + (held.has(sha) ? Math.min(ota.chunk_bytes, ota.size - i * ota.chunk_bytes) : 0), 0);
  }

  function describe(e: unknown): string {
    if (e instanceof Refusal || e instanceof LocalImageError) return e.message;
    if (e instanceof OtaUnavailableError) {
      return e.refused.some((r) => r.wrongBytes)
        ? "The download was stopped: the data differs from FlashForge's official package. Nothing of it is used. Try again, or use a package you downloaded yourself."
        : "The firmware could not be downloaded. Check your connection and try again, or use a package you downloaded yourself.";
    }
    return "This did not work, for a reason the page does not know. Try again, or choose another source.";
  }

  async function loadOne(ref: FirmwareRef): Promise<Firmware | null> {
    const url = new URL(ref.recipeUrl, globalThis.document?.baseURI);
    const response = await deps.fetch(url.href);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const recipe = (await response.json()) as DiskRecipe;
    if (recipe.version !== 2 || (recipe.local_only && !options.allowLocalOnly)) return null;
    return { version: ref.version, packUrl: new URL("base.pack", url).href, recipe };
  }

  function showReady(what: Omit<Extract<PickerState, { phase: "ready" }>, "phase">, disk: PickedDisk): void {
    set({ phase: "ready", ...what });
    options.onDisk(disk);
  }

  /** Calls `use` with every index, a few at a time. */
  async function each(indexes: readonly number[], signal: AbortSignal, use: (index: number) => Promise<void>): Promise<void> {
    let next = 0;
    // Waits for all, so that what they store is known when this returns.
    const all = await Promise.allSettled(
      Array.from({ length: PARALLEL_READS }, async () => {
        for (let index = indexes[next++]; index !== undefined; index = indexes[next++]) {
          signal.throwIfAborted();
          await use(index);
        }
      }),
    );
    for (const one of all) if (one.status === "rejected") throw one.reason;
  }

  /** A stored chunk, or null. Deletes one whose content is not what it should be. */
  async function readStored(sha: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const data = await store?.get(sha).catch(() => null);
    if (!data) return null;
    if ((await sha256Hex(data)) === sha) return new Uint8Array(data);
    await store?.remove([sha]).catch(() => undefined);
    return null;
  }

  return {
    state: () => state,
    firmware: () => firmware,
    packs: () => packs,
    canKeep: () => store !== null,
    storedBytes,
    stored() {
      const all = firmware.map((f) => ({ version: f.version, bytes: storedBytes(f.version), total: f.recipe.ota.size }));
      const most = all.reduce<StoredPackage | null>((best, one) => (one.bytes > (best?.bytes ?? 0) ? one : best), null);
      return most;
    },
    async forget() {
      await prune(new Set());
      set(state); // the view shows what is stored
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    async load() {
      set({ phase: "loading" });
      // Copies of an earlier visit. Without private storage there are none.
      void deps.removeStale().catch(() => undefined);
      if (!options.machineAvailable) return set({ phase: "unavailable" });
      const found = await Promise.allSettled(options.firmware.map(loadOne));
      firmware = found.flatMap((r) => (r.status === "fulfilled" && r.value ? [r.value] : []));
      const failed = found.some((r) => r.status === "rejected");
      packs = firmware.length > 0 ? "ready" : failed ? "failed" : "none";
      store = firmware.length > 0 ? await deps.openStore().catch(() => null) : null;
      await readHeld();
      // Chunks of versions that are no longer offered could not be shown or deleted.
      if (!failed) await prune(new Set(firmware.flatMap((f) => f.recipe.ota.chunks)));
      set({ phase: "choose", error: null });
    },

    download: (which, keep) =>
      attempt(async (signal, show) => {
        const chosen = typeof which === "string" ? firmware.find((f) => f.version === which) : await loadOne(which);
        if (!chosen) throw new Refusal(`This page does not offer firmware ${typeof which === "string" ? which : which.version}. Choose another one.`);
        const { version } = chosen;
        const { ota } = chosen.recipe;
        const parts: Uint8Array<ArrayBuffer>[] = [];
        let done = 0;
        if (keep) await prune(new Set(ota.chunks));
        const known = ota.chunks.flatMap((sha, i) => (held.has(sha) ? [i] : []));
        if (known.length > 0) show({ phase: "check", way: "official", done, total: ota.size });
        await each(known, signal, async (i) => {
          const data = await readStored(ota.chunks[i]!);
          if (!data) return;
          parts[i] = data;
          done += data.length;
          show({ phase: "check", way: "official", done, total: ota.size });
        });
        const reused = done > 0;
        const missing = ota.chunks.map((_, i) => i).filter((i) => !parts[i]);
        let result: KeepResult = !keep ? "not-asked" : store ? "kept" : "failed";
        const finish = async (source: OtaSource | null) => {
          await readHeld();
          signal.throwIfAborted();
          showReady({ way: "official", version, source, reused, keep: result }, { kind: "recipe", recipe: chosen.recipe, packUrl: chosen.packUrl, ota: new Blob(parts) });
        };
        if (missing.length === 0) return finish(null);

        show({ phase: "connect", version });
        const reader = deps.createReader(ota, { signal, vendorProbeTimeoutMs: VENDOR_PROBE_MS });
        let source: OtaSource | null = null;
        const update = () => {
          const status = reader.status();
          source = status.active ?? source;
          if (signal.aborted || !source) return;
          const vendorRefused = status.refused.some((r) => r.source.kind === "vendor");
          set({ phase: "download", version, source, vendorRefused, done, total: ota.size });
        };
        reader.subscribe(update);
        await each(missing, signal, async (i) => {
          const data = new Uint8Array(await reader.readChunk(i)); // verified
          parts[i] = data;
          done += data.length;
          update();
          if (result !== "kept") return;
          await store?.put(ota.chunks[i]!, data).catch(() => {
            result = "failed"; // no room, or evicted meanwhile; the download goes on
          });
        });
        await finish(source);
      }),

    openPackage: (file) =>
      attempt(async (signal, show) => {
        const chosen = firmware.find((f) => f.recipe.ota.size === file.size);
        if (!chosen) {
          const names = firmware.map((f) => `${f.version} (${f.recipe.ota.size.toLocaleString("en")} bytes)`).join(" or ");
          throw new Refusal(`This is not the official package ${names}. The file has ${file.size.toLocaleString("en")} bytes. It may be another version or an incomplete download.`);
        }
        const { ota } = chosen.recipe;
        for (let done = 0, i = 0; i < ota.chunks.length; i++) {
          show({ phase: "check", way: "package", done, total: ota.size });
          let data: Uint8Array;
          try {
            data = new Uint8Array(await file.slice(done, done + ota.chunk_bytes).arrayBuffer());
          } catch {
            throw new Refusal("The file can no longer be read. It was moved or changed after it was chosen. Choose it again.");
          }
          if ((await sha256Hex(data)) !== ota.chunks[i]) {
            throw new Refusal(`The file has the size of the official package ${chosen.version}, but not its content. It is damaged or was changed. Download it again.`);
          }
          done += data.length;
        }
        signal.throwIfAborted();
        showReady({ way: "package", version: chosen.version, source: null, reused: false, keep: "not-asked" }, { kind: "recipe", recipe: chosen.recipe, packUrl: chosen.packUrl, ota: file });
      }),

    openImage: (file) =>
      attempt(async (signal, show) => {
        show({ phase: "check", way: "image", done: 0, total: 0 });
        const plan = await deps.planImage(file, { signal });
        if (plan) {
          show({ phase: "confirm", ...plan });
          waiting = file;
          return;
        }
        const opened = await deps.openImage(file, { signal });
        signal.throwIfAborted();
        image = opened;
        showReady({ way: "image", version: null, source: null, reused: false, keep: "not-asked" }, { kind: "blob", blob: opened.blob });
      }),

    async confirm() {
      const file = waiting;
      if (!file) return;
      await attempt(async (signal, show) => {
        show({ phase: "unpack", done: 0, total: file.size });
        const opened = await deps.openImage(file, {
          signal,
          onProgress: (done, total) => {
            if (!signal.aborted) set({ phase: "unpack", done, total });
          },
        });
        if (signal.aborted) return opened.close();
        image = opened;
        showReady({ way: "image", version: null, source: null, reused: false, keep: "not-asked" }, { kind: "blob", blob: opened.blob });
      });
    },

    cancel() {
      if (!task && !waiting) return;
      task?.abort();
      task = null;
      waiting = null;
      set({ phase: "choose", error: null });
    },

    async change() {
      if (state.phase !== "ready") return;
      const old = image;
      image = null;
      try {
        await options.onRelease?.();
      } finally {
        await old?.close().catch(() => undefined);
        set({ phase: "choose", error: null });
      }
    },

    async dispose() {
      task?.abort();
      listeners.clear();
      const old = image;
      image = null;
      if (state.phase === "ready") await options.onRelease?.();
      await old?.close();
    },
  };
}
