// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LicenceData, load, render, unlisted } from "./render";

const root = join(import.meta.dir, "../..");
const none = { release: null, packs: [], sources: [] };
let top = "";
let dir = "";
let data: LicenceData;
beforeAll(() => {
  top = mkdtempSync(join(tmpdir(), "ad5m-licences-"));
});
afterAll(() => rmSync(top, { recursive: true, force: true }));
beforeEach(() => {
  dir = mkdtempSync(join(top, "d-"));
  cpSync(join(import.meta.dir, "texts"), join(dir, "texts"), { recursive: true });
  data = JSON.parse(readFileSync(join(import.meta.dir, "data.json"), "utf8")) as LicenceData;
});
const reload = () => {
  writeFileSync(join(dir, "data.json"), JSON.stringify(data));
  return load(dir, root);
};
const part = (name: string) => data.components.find((c) => c.name === name)!;

test("every component is on the page with all its texts", () => {
  const { texts } = reload();
  const html = render(data, texts, none);
  for (const c of data.components) expect(html).toContain(`<h3>${c.name} <span>${c.version}</span></h3>`);
  expect(html.split("<details>").length - 1).toBe(data.components.reduce((n, c) => n + c.texts.length, 0));
  expect(html).toContain("The FreeType Project (www.freetype.org)");
  expect(html).toContain("Independent JPEG Group.");
  for (const text of ["THE BEER-WARE LICENSE", "available to you by IBM on an AS-IS", "The eCos license version 2.0", "Copyright (C) 1996-2002 Julian R Seward"]) {
    expect(html).toContain(text);
  }
  expect(html).toContain("SIL OPEN FONT LICENSE Version 1.1");
  const ids = new Set([...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
  for (const [, to] of html.matchAll(/href="#([^"]+)"/g)) expect(ids.has(to!)).toBe(true);
  // No markup from a text.
  expect(html).not.toMatch(/<(?!\/?(?:section|h[23]|span|dl|dt|dd|ul|li|p|a|table|thead|tbody|tr|th|td|details|summary|pre|code)\b)/);
});

test("the cut U-Boot archive names its origin", () => {
  const { texts } = reload();
  const { source } = part("u-boot");
  expect(source.file).toEndWith("-cut.tar.bz2");
  const html = render(data, texts, { release: "packs-1", packs: [], sources: [{ name: source.file ?? "", size: 1, sha256: source.sha256 ?? "" }] });
  expect(html).toContain(`made from <a href="${source.url}">uboot-src.zip</a> (SHA-256 <code>${source.from_sha256}</code>)`);
  expect(html).toContain(`packs-1/${source.file}">our copy</a>`);
});

test("our own programs name holder, licence text and source directory", () => {
  const { texts } = reload();
  const own = data.components.filter((c) => c.source.url === "https://github.com/maci0/ad5m-emulator");
  expect(own.map((c) => `${c.group} ${c.name}`).sort()).toEqual(["boot ad5m-loader", "native ad5m machine", "native-port ad5m machine", "pack ad5m-emulator", "page ad5m-emulator", "qemu ad5m machine", "qemu eboard bootloader"]);
  for (const c of own) expect(c.copyright.join()).toMatch(/Copyright (\(c\) )?2026 Marcel W\. Wysocki/);
  const boot = part("eboard bootloader");
  expect(boot).toMatchObject({ licence: "MIT", source: { path: "firmware/eboard_iap" } });
  expect(texts.get(boot.texts[0]!.file)).toStartWith("MIT License\n\nCopyright (c) 2026 Marcel W. Wysocki\n\nPermission is hereby granted");
  const backend = texts.get(part("ad5m machine").texts[1]!.file)!;
  expect(backend).toMatch(/^ \* Tiny Code Generator for QEMU\n \*\n \* Copyright \(c\) 2009, 2011 Stefan Weil\n[\s\S]*\n \* Permission is hereby granted[\s\S]* \* THE SOFTWARE\.\n$/);
  expect(backend.split("\n").length).toBeLessThan(35);
});

test("Bun is listed apart from the page, with the text that the executable prints", () => {
  const { texts } = reload();
  const bun = part("Bun");
  expect(bun.group).toBe("local");
  expect(texts.get(bun.texts[0]!.file)).toBe(readFileSync(join(root, "../tools/local-licences.txt"), "utf8"));
  // The version and commit that build-local.sh asks for.
  expect(readFileSync(join(root, "../scripts/build-local.sh"), "utf8")).toContain(`\nwant=${bun.version}\n`);
  expect(texts.get(bun.texts[0]!.file)).toContain(`Bun ${bun.version}, commit ${bun.source.url.split("/").at(-1)}`);
  expect(render(data, texts, none)).toContain("The file is not published yet.");
  expect(render(data, texts, { ...none, release: "packs-1" })).not.toContain("The file is not published yet.");
});

test("Forge-X is told as a copy only where the site has one, and never as open source as a whole", () => {
  const { texts } = reload();
  const group = (html: string) => /<h2 id="forge-x">[\s\S]*?<table>/.exec(html)![0];
  expect(group(render(data, texts, none, true))).toContain("This site has an unchanged copy of its release, by permission of its author");
  expect(group(render(data, texts, none))).toContain("This site has no copy of it at the moment");
  expect(group(render(data, texts, none))).toContain("Not all of it is open source.");
  const forgeX = part("Forge-X");
  expect(forgeX.contains.join()).toMatch(/without published source, under LICENSE-BINARIES\.md[\s\S]*a few files of FlashForge/);
  expect(forgeX.texts.map((t) => t.name)).toEqual(["LICENSE", "LICENSE-BINARIES.md", "LICENSE-KISSFFT.txt", "LICENSE-LIBJPEG.txt", "SOURCE.txt"]);
});

test("no licence text holds lines of a patch", () => {
  const { texts } = reload();
  for (const [file, text] of texts) expect(/^\+?(?:diff --git |@@ |\+\+\+ )/m.test(text) ? file : "").toBe("");
});

test("our changes to a component are named", () => {
  const { texts } = reload();
  expect(part("klipper").changes?.map((c) => c.path)).toEqual(["tools/rootfs/patches/klipper/0001-move-like-the-factory.patch"]);
  const html = render(data, texts, none);
  expect(html).toContain("<dt>Changed by us</dt><dd><ul><li>lookahead time 0.5 s, no driver checks when a motor is enabled, see <a");
  expect(html.split("<dt>Changed by us</dt>").length - 1).toBe(data.components.filter((c) => c.changes).length);
});

test("a missing, empty or left over text stops the build", () => {
  const file = part("three.js").texts[0]!.file;
  const text = readFileSync(join(dir, "texts", file), "utf8");
  rmSync(join(dir, "texts", file));
  expect(reload).toThrow(`page three.js: licence text LICENSE (${file}) is missing`);
  writeFileSync(join(dir, "texts", file), "\n");
  expect(reload).toThrow("licence text LICENSE is empty");
  writeFileSync(join(dir, "texts", file), text);
  writeFileSync(join(dir, "texts", "extra.txt"), text);
  expect(reload).toThrow("texts/extra.txt belongs to no component");
});

test("a component without text, copyright or the installed version stops the build", () => {
  part("glib").texts = [];
  part("busybox").copyright = [];
  part("three.js").version = "0.1.0";
  expect(reload).toThrow(/busybox: no copyright line[\s\S]*glib: no licence text[\s\S]*three\.js: installed .*, listed 0\.1\.0/);
});

test("code of an unlisted package is found", () => {
  const at = (path: string) => `/x/web/node_modules/${path}`;
  expect(unlisted(["/x/web/src/main.ts", at("three/src/Three.js"), at("@xterm/xterm/lib/xterm.mjs?v=1"), "\0vite/preload-helper.js", "\0rolldown/runtime.js"], data)).toEqual([]);
  expect(unlisted([at("three/examples/jsm/libs/meshopt_decoder.module.js")], data)).toEqual([]);
  expect(unlisted([at("three/examples/jsm/libs/fflate.module.js"), at("@a/b/c.js"), "\0other/helper.js"], data)).toEqual([
    "three/examples/jsm/libs/fflate.module.js", "@a/b", "other/helper.js",
  ]);
});

test("a published release is linked next to the origin", () => {
  const { texts } = reload();
  const sources = ["glib-2.84.0.tar.xz", "qemu-11.2.0.tar.xz"].map((name) => ({ name, size: 1, sha256: "0".repeat(64) }));
  const html = render(data, texts, { release: "packs-1", packs: [], sources });
  expect(html).toContain('<a href="https://github.com/maci0/ad5m-emulator/releases/download/packs-1/glib-2.84.0.tar.xz">our copy</a>');
  expect(html.match(/It is not part of this site yet/g)).toHaveLength(2);
  expect(render(data, texts, none).match(/It is not part of this site yet/g)).toHaveLength(3);
});

test("the notices of QEMU are those of the published files", () => {
  const { texts } = reload();
  const lists = (...groups: string[]) => data.components
    .filter((c) => groups.includes(c.group) && c.name === "qemu")
    .flatMap((c) => c.texts.filter((t) => t.name.startsWith("Notices in the source files"))).map((t) => texts.get(t.file)!);
  const { qemu } = JSON.parse(readFileSync(join(root, "src/disk/published-packs.json"), "utf8")) as { qemu: Record<"wasm" | "js", { sha256: string }> };
  const parts = JSON.parse(readFileSync(join(root, "../tools/native-parts.json"), "utf8")) as Record<string, { files: Record<string, { sha256: string }> | null }>;
  const builds = [{ of: "browser", among: lists("qemu"), files: [qemu.wasm, qemu.js] },
    // A system without files has no build yet.
    ...Object.entries(parts).flatMap(([of, { files }]) => (files ? [{ of, among: lists("native", "native-port"), files: Object.values(files) }] : []))];
  for (const { of, among, files } of builds) {
    const list = among.find((text) => files.every((f) => text.includes(f.sha256)));
    expect([of, list !== undefined]).toEqual([of, true]);
    for (const name of ["hw/sd/sd.c", "system/exit-with-parent.c", "Copyright (c) 2007 CodeSourcery"]) expect(list).toContain(name);
  }
});
