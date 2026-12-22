// Reads two chunks from every live source and checks them. Not for CI: it needs
// the network and recipes built from the real packages.
//
//   AD5M_RECIPES=recipe-5.2.0/recipe.json:recipe-5.1.9/recipe.json \
//     bun test ./src/disk/ota-source.live.test.ts
import { expect, test } from "bun:test";
import { createOtaReader, sha256Hex } from "./ota-source";
import type { DiskRecipe } from "./resolver";

const recipes = (process.env.AD5M_RECIPES ?? "").split(":").filter(Boolean);
if (recipes.length === 0) console.warn("skipped: live OTA sources; set AD5M_RECIPES to run");

for (const path of recipes) {
  const { ota } = (await Bun.file(path).json()) as DiskRecipe;
  test.each(ota.sources.map((s) => [s.label, s] as const))(
    `${ota.sha256.slice(0, 8)} from %s`,
    async (_, source) => {
      const answers: string[] = [];
      const reader = createOtaReader(
        { ...ota, sources: [source] },
        {
          // Bun ignores CORS, so log the header a browser would need.
          fetch: async (url, init) => {
            const response = await fetch(url, init);
            const range = new Headers(init.headers).get("range");
            answers.push(`${range} -> ${response.status}, allow-origin: ${response.headers.get("access-control-allow-origin") ?? "none"}`);
            return response;
          },
        },
      );
      const log = [source.url];
      // The last chunk differs between versions, the middle one may not.
      for (const index of [Math.floor(ota.chunks.length / 2), ota.chunks.length - 1]) {
        const data = await reader.readChunk(index);
        const sha256 = await sha256Hex(data);
        log.push(...answers.splice(0), `chunk ${index}: ${data.length} bytes, sha256 ${sha256}`);
        expect(sha256).toBe(ota.chunks[index] ?? "");
      }
      console.log(log.join("\n  "));
      expect(reader.status().refused).toEqual([]);
    },
    150_000,
  );
}
