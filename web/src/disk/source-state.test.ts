// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from "bun:test";
import { LocalImageError, type LocalImage } from "./local-image";
import { createOtaReader, sha256Hex } from "./ota-source";
import type { PackageStore } from "./package-store";
import { openPickedDisk, type PickedDisk } from "./recipe-disk";
import type { DiskRecipe } from "./resolver";
import { createPicker, type PickerDeps, type PickerState } from "./source-state";

const CHUNK = 1024;
const pack = Uint8Array.from({ length: CHUNK * 10 + 5 }, (_, i) => ((i * 7) >> 3) + (i >> 10) * 37); // no two chunks are equal
const other = Uint8Array.from(pack, (b) => b ^ 1);
const VENDOR = "https://vendor.test/a.tgz";
const ARCHIVE = "https://archive.test/a.tgz";

async function recipe(data = pack, localOnly = false): Promise<DiskRecipe> {
  const chunks: string[] = [];
  for (let o = 0; o < data.length; o += CHUNK) chunks.push(await sha256Hex(data.subarray(o, o + CHUNK)));
  return {
    version: 2, sector_size: 512, disk_size: 2048, local_only: localOnly,
    ota: {
      size: data.length, sha256: await sha256Hex(data), chunk_bytes: CHUNK, chunks,
      sources: [
        { id: "v", label: "V", url: VENDOR, kind: "vendor" },
        { id: "a", label: "A", url: ARCHIVE, kind: "archive" },
      ],
    },
    base: { compression: "gzip", chunk_bytes: CHUNK, pack_size: 0, chunks: [] },
    extents: [{ start: 0, count: 2, src: "ota", off: 512 }, { start: 2, count: 2, src: "zero", off: 0 }],
  };
}

type Server = (url: string, init: RequestInit) => Promise<Response>;
const ranges = (data: Uint8Array): Server => async (_, init) => {
  const [from, to] = /bytes=(\d+)-(\d+)/.exec(new Headers(init.headers).get("range") ?? "")!.slice(1).map(Number) as [number, number];
  return new Response(new Uint8Array(data.subarray(from, to + 1)), { status: 206 });
};
const refuses: Server = () => Promise.reject(new TypeError("Failed to fetch"));
/** Never answers, but obeys the signal. */
const hangs: Server = (_, init) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));

const quick = { retryAfterMs: [1, 1], silentMs: 60, behindOthersMs: 120 };

interface Setup {
  vendor?: Server;
  archive?: Server;
  json?: DiskRecipe | null;
  allowLocalOnly?: boolean;
  deps?: Partial<PickerDeps>;
  store?: PackageStore | null;
}

async function setup({ vendor = refuses, archive = ranges(pack), json, allowLocalOnly = false, deps = {}, store = null }: Setup = {}) {
  const document = json === undefined ? await recipe() : json;
  const seen: PickerState[] = [];
  const disks: PickedDisk[] = [];
  const calls: string[] = [];
  const picker = createPicker(
    {
      firmware: [{ version: "5.2.0", recipeUrl: "https://site.test/fw/recipe.json" }],
      machineAvailable: true,
      allowLocalOnly,
      onDisk: (d) => disks.push(d),
      onRelease: async () => { await Bun.sleep(1); calls.push("release"); },
    },
    {
      fetch: async () => (document ? Response.json(document) : new Response("", { status: 404 })),
      createReader: (ota, o) => createOtaReader(ota, { ...o, probeTimeoutMs: 30, limits: quick, fetch: (url, init) => (url === VENDOR ? vendor : archive)(url, init) }),
      removeStale: async () => { calls.push("stale"); },
      planImage: async () => null,
      openImage: async () => image(calls),
      openStore: async () => store,
      limits: quick,
      ...deps,
    },
  );
  picker.subscribe((s) => seen.push(s));
  await picker.load();
  return { picker, seen, disks, calls, phases: () => seen.map((s) => s.phase).filter((p, i, all) => p !== all[i - 1]) };
}

const image = (calls: string[]): LocalImage => ({ blob: new Blob(["disk"]), size: 4, read: async () => new Uint8Array(), close: async () => void calls.push("close") });
const error = (s: PickerState) => (s.phase === "choose" ? s.error : `phase ${s.phase}`);

test("without a machine nothing is offered or requested", async () => {
  const fail = () => { throw new Error("no request expected"); };
  const none = createPicker(
    { machineAvailable: false, firmware: [{ version: "5.2.0", recipeUrl: "https://site.test/r.json" }], onDisk: () => {} },
    { removeStale: async () => {}, fetch: fail, openStore: fail },
  );
  await none.load();
  expect(none.state()).toEqual({ phase: "unavailable" });
});

test("a machine without a publishable pack still takes an own image", async () => {
  const local = await recipe(pack, true);
  for (const json of [null, local]) {
    const { picker, disks } = await setup({ json });
    expect([picker.packs(), picker.firmware().length, picker.canKeep()]).toEqual(["none", 0, false]);
    await picker.openImage(new Blob(["x"]));
    expect(disks).toHaveLength(1);
  }
  expect((await setup({ json: local, allowLocalOnly: true })).picker.packs()).toBe("ready");
});

test("a recipe that cannot be read offers another try", async () => {
  let online = false;
  const good = Response.json(await recipe());
  const { picker } = await setup({ deps: { fetch: async () => { if (!online) throw new TypeError("offline"); return good; } } });
  expect([picker.state().phase, picker.packs()]).toEqual(["choose", "failed"]);
  online = true;
  await picker.load();
  expect(picker.packs()).toBe("ready");
});

test("a version whose recipe does not come is named beside the one that is offered", async () => {
  const good = JSON.stringify(await recipe());
  let broken = true;
  const picker = createPicker(
    { machineAvailable: true, firmware: ["5.2.0", "5.1.9"].map((version) => ({ version, recipeUrl: `https://site.test/${version}.json` })), onDisk: () => {} },
    { removeStale: async () => {}, limits: quick, openStore: async () => null, fetch: async (url) => (broken && String(url).includes("5.2.0") ? new Response("", { status: 500 }) : new Response(good)) },
  );
  await picker.load();
  expect([picker.packs(), picker.firmware().map((f) => f.version), picker.packsError()]).toEqual(["ready", ["5.1.9"], { versions: ["5.2.0"], why: expect.stringContaining("HTTP 500"), gone: false }]);
  broken = false;
  await picker.load();
  expect([picker.firmware().map((f) => f.version), picker.packsError()]).toEqual([["5.2.0", "5.1.9"], null]);
});

test("download: FlashForge refuses, the archive delivers, the disk reads", async () => {
  const { picker, seen, disks, phases, calls } = await setup();
  await picker.download("5.2.0", false);
  expect(phases()).toEqual(["loading", "choose", "connect", "download", "ready"]);
  expect(calls).toEqual(["stale"]);
  const last = seen.filter((s) => s.phase === "download").at(-1)!;
  expect(last).toMatchObject({ source: { kind: "archive" }, vendorRefused: true, done: pack.length, total: pack.length });
  expect(picker.state()).toMatchObject({ way: "official", version: "5.2.0", source: { kind: "archive" } });
  const disk = disks[0]!;
  if (disk.kind !== "recipe") throw new Error("wrong kind");
  expect(disk.packUrl).toBe("https://site.test/fw/base.pack");
  expect(new Uint8Array(await disk.ota.arrayBuffer())).toEqual(pack);
  const opened = await openPickedDisk(structuredClone(disk));
  expect(await opened.read(100, 1000)).toEqual(Uint8Array.from({ length: 1000 }, (_, i) => (i + 100 < 1024 ? pack[512 + 100 + i]! : 0)));
});

test("a disk that is not on offer is downloaded by its reference", async () => {
  const { picker, disks } = await setup();
  await picker.download({ version: "5.1.0", recipeUrl: "https://site.test/earlier/recipe.json" }, false);
  expect(picker.state()).toMatchObject({ phase: "ready", version: "5.1.0" });
  expect(disks[0]).toMatchObject({ packUrl: "https://site.test/earlier/base.pack" });
});

test("bytes of parts that are not whole yet count, and those of a broken try do not", async () => {
  let wrong = true;
  const halves: Server = async (url, init) => {
    const whole = new Uint8Array(await (await ranges(pack)(url, init)).arrayBuffer());
    if (wrong && whole.length === CHUNK) {
      wrong = false;
      whole[CHUNK - 1]! ^= 1;
    }
    return new Response(new ReadableStream({
      async start(body) {
        body.enqueue(whole.slice(0, CHUNK / 2));
        await Bun.sleep(5);
        if (whole.length > CHUNK / 2) body.enqueue(whole.slice(CHUNK / 2));
        body.close();
      },
    }), { status: 206 });
  };
  const { picker, seen } = await setup({ archive: halves });
  await picker.download("5.2.0", false);
  const shown = seen.flatMap((s) => (s.phase === "download" ? [s.done] : []));
  expect(shown.some((n) => n > 0 && n < CHUNK * 4 && n % CHUNK === CHUNK / 2)).toBe(true);
  expect([Math.max(...shown), shown.at(-1), picker.state().phase]).toEqual([pack.length, pack.length, "ready"]);
});

/** A picker whose list comes when the test lets it. `held` parts of the package are stored. */
async function slowList(answers: Record<string, () => Response>, stored: string[] = []) {
  const come = Promise.withResolvers<void>();
  const disks: PickedDisk[] = [];
  const seen: PickerState[] = [];
  const reads: string[] = [];
  const picker = createPicker(
    { machineAvailable: true, firmware: Object.keys(answers).map((version) => ({ version, recipeUrl: `https://site.test/${version}.json` })), onDisk: (d) => disks.push(d) },
    {
      removeStale: async () => {}, limits: quick,
      openStore: async () => ({ list: async () => stored, get: async (sha: string) => { reads.push(sha); return null; }, remove: async () => {}, put: async () => {} }) as unknown as PackageStore,
      createReader: (ota, o) => createOtaReader(ota, { ...o, probeTimeoutMs: 30, limits: quick, fetch: (url, init) => (url === VENDOR ? refuses : ranges(pack))(url, init) }),
      fetch: async (url) => { await come.promise; return answers[/([\d.]+)\.json$/.exec(url)![1]!]!(); },
    },
  );
  picker.subscribe((s) => seen.push(s));
  const loaded = picker.load();
  return { picker, disks, reads, loaded, come: () => come.resolve(), phases: () => seen.map((s) => s.phase).filter((p, i, all) => p !== all[i - 1]) };
}

test("a start that is asked for before the list is there comes with the list", async () => {
  const json = JSON.stringify(await recipe());
  const first = await sha256Hex(pack.subarray(0, CHUNK));
  for (const which of ["5.2.0", { version: "5.2.0", recipeUrl: "https://site.test/5.2.0.json" }]) {
    // The list of the other version does not come at all.
    const { picker, disks, reads, loaded, come, phases } = await slowList({ "5.2.0": () => new Response(json), "5.1.9": () => new Response("", { status: 404 }) }, [first]);
    const run = picker.download(which, false);
    await Bun.sleep(5);
    // An empty choice here would stay in the view.
    expect(picker.state()).toEqual({ phase: "loading", trouble: null });
    come();
    await Promise.all([run, loaded]);
    expect(picker.state()).toMatchObject({ phase: "ready", version: "5.2.0" });
    expect(disks).toHaveLength(1);
    expect(phases()).not.toContain("choose");
    // What is stored was looked at first.
    expect(reads).toEqual([first]);
  }
});

test("a start before the list says why the list of its version did not come", async () => {
  const json = JSON.stringify(await recipe());
  const { picker, disks, loaded, come } = await slowList({ "5.2.0": () => new Response("", { status: 500 }), "5.1.9": () => new Response(json) });
  const run = picker.download("5.2.0", false);
  come();
  await Promise.all([run, loaded]);
  expect(error(picker.state())).toContain("HTTP 500");
  expect([picker.packs(), picker.firmware().map((f) => f.version), disks.length]).toEqual(["ready", ["5.1.9"], 0]);
  // The other one can still be started.
  await picker.download("5.1.9", false);
  expect(disks).toHaveLength(1);
});

test("the last start before the list counts, and a cancelled one does not come", async () => {
  const json = JSON.stringify(await recipe());
  const both = { "5.2.0": () => new Response(json), "5.1.9": () => new Response(json) };
  const two = await slowList(both);
  const runs = [two.picker.download("5.2.0", false), two.picker.download("5.1.9", false)];
  two.come();
  await Promise.all([...runs, two.loaded]);
  expect(two.picker.state()).toMatchObject({ phase: "ready", version: "5.1.9" });
  expect(two.disks).toHaveLength(1);

  const none = await slowList(both);
  const run = none.picker.download("5.2.0", false);
  none.picker.cancel();
  expect(none.picker.state().phase).toBe("loading");
  none.come();
  await Promise.all([run, none.loaded]);
  expect([none.picker.state(), none.disks.length]).toEqual([{ phase: "choose", error: null }, 0]);
});

test("the recipe of an earlier printer: trouble is told, and Cancel ends its request", async () => {
  const earlier = { version: "5.1.0", recipeUrl: "https://site.test/earlier/recipe.json" };
  const json = JSON.stringify(await recipe());
  let tries = 0;
  const slow = createPicker(
    { machineAvailable: true, firmware: [], onDisk: () => {} },
    { removeStale: async () => {}, openStore: async () => null, limits: quick, createReader: () => { throw new Error("far enough"); }, fetch: async () => (tries++ === 0 ? new Response("", { status: 500 }) : new Response(json)) },
  );
  const states: PickerState[] = [];
  slow.subscribe((s) => states.push(s));
  await slow.load();
  await slow.download(earlier, false);
  expect(states.filter((s) => s.phase === "connect").map((s) => s.trouble?.text ?? null)).toEqual([null, expect.stringContaining("HTTP 500. Trying again."), null, null]);

  let ended = false;
  const silent = createPicker(
    { machineAvailable: true, firmware: [], onDisk: () => {} },
    { removeStale: async () => {}, openStore: async () => null, fetch: (_url, init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => { ended = true; reject(init.signal!.reason); })) },
  );
  await silent.load();
  const run = silent.download(earlier, false);
  await Bun.sleep(1);
  silent.cancel();
  await run;
  expect([silent.state(), ended]).toEqual([{ phase: "choose", error: null }, true]);
});

test("FlashForge is used when it answers, and a silent server costs little time", async () => {
  const direct = await setup({ vendor: ranges(pack) });
  await direct.picker.download("5.2.0", false);
  expect(direct.picker.state()).toMatchObject({ source: { kind: "vendor" } });
  expect(direct.seen.some((s) => s.phase === "download" && s.vendorRefused)).toBe(false);
  const slow = await setup({ vendor: hangs });
  await slow.picker.download("5.2.0", false);
  expect(slow.picker.state()).toMatchObject({ source: { kind: "archive" } });
});

const trouble = (s: PickerState) => (s.phase === "download" ? s.trouble : null);
async function until(picker: { state(): PickerState }, wanted: (s: PickerState) => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !wanted(picker.state()); i++) await Bun.sleep(1);
}

test("wrong bytes and a dead connection give different reasons, no disk, and wait for the visitor", async () => {
  for (const [archive, reason] of [[ranges(other), "differs from FlashForge's official package"], [refuses, "from archive.test: the server could not be reached, 3 times in a row"], [hangs, "no data came"]] as const) {
    const { picker, disks } = await setup({ archive });
    const running = picker.download("5.2.0", false);
    await until(picker, (s) => trouble(s)?.state === "stopped");
    expect(trouble(picker.state())!.text).toContain(reason);
    expect(disks).toEqual([]);
    picker.cancel();
    await running;
    await Bun.sleep(5);
    expect(picker.state()).toEqual({ phase: "choose", error: null }); // no late progress
  }
});

test("another try keeps what has come", async () => {
  const sent: string[] = [];
  let up = false;
  const archive: Server = (url, init) => {
    const range = new Headers(init.headers).get("range")!;
    if (!up && sent.length >= 5) return refuses(url, init);
    sent.push(range);
    return ranges(pack)(url, init);
  };
  const { picker, disks } = await setup({ archive });
  const running = picker.download("5.2.0", false);
  await until(picker, (s) => trouble(s)?.state === "stopped");
  expect(picker.state()).toMatchObject({ done: 5 * CHUNK });
  up = true;
  picker.again();
  await running;
  expect(picker.state().phase).toBe("ready");
  expect(new Set(sent).size).toBe(sent.length); // nothing twice
  expect(disks).toHaveLength(1);
});

test("a recipe that is no longer on the site asks for a new page", async () => {
  // The address of the page, as in a browser.
  Object.defineProperty(globalThis, "location", { value: { href: "https://site.test/" }, configurable: true });
  try {
    const picker = createPicker(
      { machineAvailable: true, firmware: [{ version: "5.2.0", recipeUrl: "https://site.test/fw/recipe.json", recipe: { size: 1, sha256: "0" } }], onDisk: () => {} },
      { removeStale: async () => {}, limits: quick, fetch: async () => new Response("", { status: 404 }) },
    );
    await picker.load();
    expect([picker.packs(), picker.packsError()]).toEqual(["failed", { versions: ["5.2.0"], why: expect.stringContaining("Reload the page."), gone: true }]);
  } finally {
    Reflect.deleteProperty(globalThis, "location");
  }
});

test("a cancelled download stops its requests and can be started again", async () => {
  let block = true;
  const signals: AbortSignal[] = [];
  const archive: Server = (url, init) => {
    if (!block) return ranges(pack)(url, init);
    signals.push(init.signal!);
    return hangs(url, init);
  };
  const { picker, disks } = await setup({ archive });
  const running = picker.download("5.2.0", false);
  while (signals.length < 4) await Bun.sleep(1);
  picker.cancel();
  expect(picker.state()).toEqual({ phase: "choose", error: null });
  await running;
  expect(signals.every((s) => s.aborted)).toBe(true);
  expect(picker.state()).toEqual({ phase: "choose", error: null });
  block = false;
  await picker.download("5.2.0", false);
  expect(picker.state().phase).toBe("ready");
  expect(disks).toHaveLength(1);
});

test("a local package is checked as a whole", async () => {
  const { picker, disks } = await setup();
  await picker.openPackage(new Blob([pack]));
  expect(picker.state()).toMatchObject({ phase: "ready", way: "package", version: "5.2.0" });
  expect(disks).toHaveLength(1);
  await picker.change();
  await picker.openPackage(new Blob([pack.subarray(1)]));
  expect(error(picker.state())).toContain("not FlashForge's package for the Adventurer 5M Pro with firmware 5.2.0");
  // Only the names that the printer takes from a stick.
  for (const [name, stick] of [["Adventurer5MPro-5.1.7.tgz", true], ["Adventurer5MPro-ForgeX-1.4.2.tgz", true], ["Adventurer5M-5.1.9.tgz", false], ["Adventurer5MPro-2.3.1.zip", false]] as const) {
    await picker.openPackage(new File([pack.subarray(1)], name));
    expect([name, error(picker.state())?.includes("with the file on the USB stick")]).toEqual([name, stick]);
  }
  const middle = new Uint8Array(pack);
  middle[CHUNK * 5]! ^= 1; // useFile checks only the first and the last chunk
  await picker.openPackage(new Blob([middle]));
  expect(error(picker.state())).toContain("not its content");
  expect(disks).toHaveLength(1);
});

test("own image: raw starts at once, .gz asks first; the copy is closed after the machine", async () => {
  const raw = await setup();
  await raw.picker.openImage(new Blob(["x"]));
  expect(raw.disks).toMatchObject([{ kind: "blob" }]);
  await raw.picker.change();
  expect(raw.calls).toEqual(["stale", "release", "close"]);

  const gz = await setup({ deps: { planImage: async () => ({ needed: 9, free: 10 }) } });
  await gz.picker.openImage(new Blob(["x"]));
  expect(gz.picker.state()).toEqual({ phase: "confirm", needed: 9, free: 10 });
  expect(gz.disks).toEqual([]);
  gz.picker.cancel();
  await gz.picker.confirm(); // nothing waits any more
  expect(gz.picker.state()).toEqual({ phase: "choose", error: null });
  await gz.picker.openImage(new Blob(["x"]));
  await gz.picker.confirm();
  expect(gz.disks).toHaveLength(1);
  await gz.picker.dispose();
  expect(gz.calls).toEqual(["stale", "release", "close"]);
});

test("an image that finishes after a cancel is closed, and a refusal keeps its reason", async () => {
  const calls: string[] = [];
  let finish = () => {};
  const late = await setup({
    deps: {
      planImage: async () => ({ needed: 1, free: undefined }),
      openImage: () => new Promise((resolve) => { finish = () => resolve(image(calls)); }),
    },
  });
  await late.picker.openImage(new Blob(["x"]));
  const running = late.picker.confirm();
  late.picker.cancel();
  finish();
  await running;
  expect(calls).toEqual(["close"]);
  expect(late.disks).toEqual([]);
  const bad = await setup({ deps: { planImage: () => Promise.reject(new LocalImageError("damaged", "Reason to show")) } });
  await bad.picker.openImage(new Blob(["x"]));
  expect(error(bad.picker.state())).toBe("Reason to show");
});

/** A store in memory. `room`: chunks it takes before the quota is used up. */
function memoryStore(room = Infinity) {
  const chunks = new Map<string, Uint8Array>();
  const store: PackageStore = {
    list: async () => [...chunks.keys()],
    get: async (sha) => chunks.get(sha) ?? null,
    put: async (sha, data) => {
      if (chunks.size >= room) throw new DOMException("full", "QuotaExceededError");
      expect(await sha256Hex(data)).toBe(sha); // only verified chunks
      chunks.set(sha, data);
    },
    remove: async (shas) => { for (const sha of shas) chunks.delete(sha); },
  };
  return { chunks, store };
}

/** An archive that counts the chunks it sends and can stop after some. */
function counting(limit = Infinity, data = pack) {
  const sent: string[] = [];
  const server: Server = (url, init) => {
    const range = new Headers(init.headers).get("range")!;
    if (sent.length >= limit) return hangs(url, init);
    sent.push(range);
    return ranges(data)(url, init);
  };
  return { sent, server };
}

test("a kept package is reused without a request, and deleted on demand", async () => {
  const { store, chunks } = memoryStore();
  const first = await setup({ store });
  expect(first.picker.stored()).toBeNull();
  await first.picker.download("5.2.0", true);
  expect(first.picker.state()).toMatchObject({ phase: "ready", keep: "kept", reused: false });

  const offline = await setup({ store, archive: refuses });
  expect(offline.picker.stored()).toEqual({ version: "5.2.0", bytes: pack.length, total: pack.length });
  await offline.picker.download("5.2.0", false);
  expect(offline.picker.state()).toMatchObject({ phase: "ready", source: null, reused: true });
  expect(offline.phases()).not.toContain("connect");
  const disk = offline.disks[0]!;
  if (disk.kind !== "recipe") throw new Error("wrong kind");
  expect(new Uint8Array(await disk.ota.arrayBuffer())).toEqual(pack);
  await offline.picker.change();
  await offline.picker.forget();
  expect([offline.picker.stored(), chunks.size]).toEqual([null, 0]);
});

test("nothing is stored unless the visitor asks", async () => {
  const { store, chunks } = memoryStore();
  const { picker } = await setup({ store });
  await picker.download("5.2.0", false);
  expect(picker.state()).toMatchObject({ phase: "ready", keep: "not-asked" });
  expect(chunks.size).toBe(0);
});

test("a cancelled download continues where it stopped", async () => {
  const { store } = memoryStore();
  const part = counting(4);
  const first = await setup({ store, archive: part.server });
  const running = first.picker.download("5.2.0", true);
  for (let i = 0; i < 400 && !(part.sent.length === 4 && first.picker.state().phase === "download" && (await store.list()).length === 4); i++) await Bun.sleep(1);
  first.picker.cancel();
  await running;
  expect(first.picker.stored()).toMatchObject({ bytes: 4 * CHUNK });
  expect(first.seen.at(-1)).toEqual({ phase: "choose", error: null });
  const rest = counting();
  const second = await setup({ store, archive: rest.server });
  await second.picker.download("5.2.0", true);
  expect(rest.sent).toHaveLength(7); // of 11
  expect(second.picker.state()).toMatchObject({ phase: "ready", reused: true, source: { kind: "archive" } });
});

test("a damaged or evicted chunk is downloaded again", async () => {
  const { store, chunks } = memoryStore();
  await (await setup({ store })).picker.download("5.2.0", true);
  const { ota } = await recipe();
  chunks.set(ota.chunks[2]!, new Uint8Array(CHUNK));
  const again = counting();
  const { picker, disks } = await setup({ store, archive: again.server });
  chunks.delete(ota.chunks[5]!); // after the page has listed it
  await picker.download("5.2.0", true);
  expect(again.sent.sort()).toEqual(["bytes=2048-3071", "bytes=5120-6143"]);
  const disk = disks[0]!;
  if (disk.kind !== "recipe") throw new Error("wrong kind");
  expect(new Uint8Array(await disk.ota.arrayBuffer())).toEqual(pack);
  expect(await sha256Hex(chunks.get(ota.chunks[2]!)!)).toBe(ota.chunks[2]!);
});

test("a full quota, a failing store and no store at all end in a normal download", async () => {
  const broken = () => Promise.reject(new DOMException("gone", "InvalidStateError"));
  for (const store of [memoryStore(3).store, { list: broken, get: broken, put: broken, remove: broken }, null]) {
    const { picker, disks, seen } = await setup({ store });
    await picker.download("5.2.0", true);
    expect(picker.state()).toMatchObject({ phase: "ready", keep: "failed" });
    expect(disks).toHaveLength(1);
    expect(seen.some((s) => s.phase === "choose" && s.error)).toBe(false);
  }
  const throwing = await setup({ deps: { openStore: broken } });
  expect(throwing.picker.canKeep()).toBe(false);
});

test("one version is stored at a time, and versions no longer offered are dropped", async () => {
  const { store, chunks } = memoryStore();
  await (await setup({ store })).picker.download("5.2.0", true);
  const shared = new Uint8Array(pack);
  shared.fill(9, CHUNK * 3); // the first three chunks are equal
  const deps: Partial<PickerDeps> = { fetch: async (url) => Response.json(await recipe(url.includes("b.json") ? shared : pack)) };
  const picker = createPicker(
    { machineAvailable: true, firmware: [{ version: "A", recipeUrl: "https://site.test/a.json" }, { version: "B", recipeUrl: "https://site.test/b.json" }], onDisk: () => {} },
    { ...deps, removeStale: async () => {}, openStore: async () => store, createReader: (ota, o) => createOtaReader(ota, { ...o, fetch: (url, init) => (url === VENDOR ? refuses : ranges(shared))(url, init) }) },
  );
  await picker.load();
  expect(picker.stored()).toMatchObject({ version: "A", bytes: pack.length });
  expect(picker.storedBytes("B")).toBe(3 * CHUNK);
  await picker.download("B", true);
  expect(picker.stored()).toMatchObject({ version: "B", bytes: shared.length });
  expect(picker.storedBytes("A")).toBe(3 * CHUNK);
  await setup({ store, json: await recipe(other) });
  expect(chunks.size).toBe(0);
});

test("openPickedDisk reads an own image and names a lost file", async () => {
  const disk = await openPickedDisk({ kind: "blob", blob: new Blob(["0123456789"]) });
  expect(disk.size).toBe(10);
  expect(new TextDecoder().decode(await disk.read(3, 4))).toBe("3456");
  const lost = { size: 5, slice: () => ({ arrayBuffer: () => Promise.reject(new Error("/home/x/a.img")) }) } as unknown as Blob;
  expect((await openPickedDisk({ kind: "blob", blob: lost })).read(0, 1)).rejects.toThrow("can no longer be read");
});
