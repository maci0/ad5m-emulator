import { describe, expect, test } from "bun:test";
import { createOtaReader, OtaUnavailableError, sha256Hex, type OtaSource, type RecipeOta } from "./ota-source";

const CHUNK = 1024;
const quick = { retryAfterMs: [1, 1], silentMs: 60, behindOthersMs: 120 };
const pkg = Uint8Array.from({ length: CHUNK * 2 + 100 }, (_, i) => (i * 7 + (i >> 8)) & 0xff);
const vendor: OtaSource = { id: "flashforge", label: "FlashForge server", url: "https://vendor.test/p.tgz", kind: "vendor" };
const archive: OtaSource = { id: "archive", label: "Archive", url: "https://archive.test/p.tgz", kind: "archive" };

async function ota(sources: OtaSource[] = [vendor, archive]): Promise<RecipeOta> {
  const chunks: string[] = [];
  for (let i = 0; i < pkg.length; i += CHUNK) chunks.push(await sha256Hex(pkg.subarray(i, i + CHUNK)));
  return { size: pkg.length, sha256: await sha256Hex(pkg), chunk_bytes: CHUNK, chunks, sources };
}

type Handler = (start: number, end: number) => Response;

function fakeFetch(handlers: Record<string, Handler>) {
  const calls: { url: string; headers: string[] }[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers);
    calls.push({ url, headers: [...headers.keys()] });
    const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get("range") ?? "");
    const handler = handlers[url];
    if (!match || !handler) throw new TypeError("Failed to fetch");
    return handler(Number(match[1]), Number(match[2]) + 1);
  };
  return { fetch, calls };
}

const good: Handler = (a, b) => new Response(pkg.slice(a, b), { status: 206 });
const corsRefusal: Handler = () => {
  throw new TypeError("Failed to fetch");
};

describe("createOtaReader", () => {
  test("a CORS refusal falls through and is remembered", async () => {
    const net = fakeFetch({ [vendor.url]: corsRefusal, [archive.url]: good });
    const reader = createOtaReader(await ota(), { fetch: net.fetch, limits: quick });
    const seen: (string | null)[] = [];
    reader.subscribe((s) => seen.push(s.active?.id ?? null));

    const [a, b] = await Promise.all([reader.readChunk(0), reader.readChunk(2)]);
    expect(a).toEqual(pkg.slice(0, CHUNK));
    expect(b).toEqual(pkg.slice(CHUNK * 2));
    await reader.readChunk(1);

    expect(net.calls.filter((c) => c.url === vendor.url)).toHaveLength(1);
    expect(net.calls.every((c) => c.headers.join() === "range")).toBe(true);
    expect(reader.status().active).toEqual(archive);
    expect(reader.status().refused).toEqual([{ source: vendor, reason: expect.stringContaining("lets no other page read the file"), wrongBytes: false }]);
    expect(seen).toEqual([null, "archive"]);
  });

  test("wrong bytes from the first source are rejected and the second is used", async () => {
    const wrong: Handler = (a, b) => new Response(pkg.slice(a, b).map((v) => v ^ 1), { status: 206 });
    const net = fakeFetch({ [vendor.url]: wrong, [archive.url]: good });
    const reader = createOtaReader(await ota(), { fetch: net.fetch, limits: quick });
    expect(await reader.readChunk(1)).toEqual(pkg.slice(CHUNK, CHUNK * 2));
    expect(reader.status().active?.id).toBe("archive");
    expect(reader.status().refused[0]?.reason).toContain("is not that of the original file");
  });

  test("a server without range support is refused before the body is read", async () => {
    let cancelled = false;
    const whole: Handler = () =>
      new Response(new ReadableStream({ cancel: () => void (cancelled = true) }), { status: 200 });
    const net = fakeFetch({ [vendor.url]: whole, [archive.url]: good });
    const reader = createOtaReader(await ota(), { fetch: net.fetch, limits: quick });
    await reader.readChunk(0);
    expect(cancelled).toBe(true);
    expect(reader.status().refused[0]?.reason).toContain("HTTP 200");
  });

  test("one dropped connection is retried", async () => {
    let requests = 0;
    const flaky: Handler = (a, b) => {
      if (++requests === 1) throw new TypeError("network error");
      return good(a, b);
    };
    const net = fakeFetch({ [vendor.url]: flaky });
    const reader = createOtaReader(await ota([vendor]), { fetch: net.fetch, limits: quick });
    expect(await reader.readChunk(0)).toEqual(pkg.slice(0, CHUNK));
    expect(reader.status().refused).toEqual([]);
  });

  test("the error names every source, and a local file then works", async () => {
    const net = fakeFetch({});
    const reader = createOtaReader(await ota(), { fetch: net.fetch, limits: quick });
    const err = await reader.readChunk(0).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OtaUnavailableError);
    expect(String(err)).toContain("FlashForge server");
    expect(String(err)).toContain("Archive");

    const requests = net.calls.length;
    await reader.useFile(new Blob([pkg]), "Adventurer5MPro.tgz");
    expect(await reader.readChunk(2)).toEqual(pkg.slice(CHUNK * 2));
    expect(reader.status().active).toMatchObject({ kind: "file", label: "Adventurer5MPro.tgz" });
    expect(net.calls).toHaveLength(requests);
  });

  test("a truncated or foreign local file is refused with a clear error", async () => {
    const net = fakeFetch({ [archive.url]: good });
    const reader = createOtaReader(await ota([archive]), { fetch: net.fetch, limits: quick });
    await reader.readChunk(0);
    expect(reader.useFile(new Blob([pkg.slice(0, 1500)]), "part.tgz")).rejects.toThrow(
      `part.tgz is incomplete or another version: it has 1500 bytes, the official package has ${pkg.length}`,
    );
    expect(reader.useFile(new Blob([new Uint8Array(pkg.length)]), "other.tgz")).rejects.toThrow(
      "other.tgz: chunk 0 differs from the official package",
    );
    expect(reader.status().active?.id).toBe("archive");
  });

  test("a local file that is wrong further in gives way to the next source", async () => {
    const bad = pkg.slice();
    bad[CHUNK + 5]! ^= 1;
    const net = fakeFetch({ [archive.url]: good });
    const reader = createOtaReader(await ota([archive]), { fetch: net.fetch, limits: quick });
    await reader.useFile(new Blob([bad]), "bad.tgz");
    expect(await reader.readChunk(1)).toEqual(pkg.slice(CHUNK, CHUNK * 2));
    expect(reader.status().refused[0]?.source.label).toBe("bad.tgz");
  });

  test("retry gives refused sources another chance", async () => {
    let up = false;
    const net = fakeFetch({ [archive.url]: (a, b) => (up ? good(a, b) : corsRefusal(a, b)) });
    const reader = createOtaReader(await ota([archive]), { fetch: net.fetch, limits: quick });
    await expect(reader.readChunk(0)).rejects.toThrow("Archive");
    up = true;
    reader.retry();
    expect(await reader.readChunk(0)).toEqual(pkg.slice(0, CHUNK));
  });
});
