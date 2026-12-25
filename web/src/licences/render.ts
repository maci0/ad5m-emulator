// Build step of the licence page. It puts the components of data.json with
// their full licence texts into licences.html, and stops the build if a text,
// a version or a copyright line is missing, or if the site contains code from
// a package that data.json does not list. tools/image/licence-data.ts writes
// data.json and texts/.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";
import { type PublishedPacks, releaseName } from "../disk/published";

export type Group = "pack" | "boot" | "qemu" | "native" | "native-port" | "page" | "local" | "forge-x";

export interface Component {
  group: Group;
  name: string;
  version: string;
  licence: string;
  contains: string[];
  copyright: string[];
  source: { url: string; file?: string; sha256?: string; path?: string; from?: string; from_sha256?: string };
  texts: { name: string; file: string }[];
  note?: string;
  /** Number of patches in the source release. */
  patches?: number;
  /** What we changed, and the file of our repository that does it. */
  changes?: { what: string; path: string }[];
  /** npm package whose code is in the site. */
  package?: string;
  /** Of the group native-port: `windows`, `macos`. */
  systems?: string[];
  /** Files of another package that belong to this component. */
  modules?: string[];
}

export interface LicenceData {
  credits: { component: string; text: string }[];
  components: Component[];
}

const TITLES: Record<Group, string> = {
  page: "Parts of the page",
  qemu: "Emulator in the browser",
  native: "Emulator for Linux",
  "native-port": "Emulator for Windows and macOS",
  boot: "Boot loader of the emulated printer",
  pack: "Base system of the emulated printer",
  local: "Program for Linux",
  "forge-x": "Forge-X for the USB stick",
};
const GROUPS: Group[] = ["page", "qemu", "boot", "pack", "forge-x", "local", "native", "native-port"];

export const SYSTEMS: Record<string, string> = { windows: "Windows", macos: "macOS" };

const HTML: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const esc = (text: string): string => text.replace(/[&<>"]/g, (c) => HTML[c]!);
const id = (c: Component): string => `${c.group}-${c.name.toLowerCase().replace(/[^a-z0-9.]+/g, "-")}`;

/** Reads data.json and every text. Throws on anything missing or left over. */
export function load(dir: string, root: string): { data: LicenceData; texts: Map<string, string> } {
  const data = JSON.parse(readFileSync(join(dir, "data.json"), "utf8")) as LicenceData;
  const texts = new Map<string, string>();
  const problems: string[] = [];
  for (const c of data.components) {
    const name = `${c.group} ${c.name}`;
    if (!TITLES[c.group]) problems.push(`${name}: unknown group`);
    if (!c.version || !c.licence) problems.push(`${name}: no version or licence`);
    // "blessing": the notice of SQLite, whose author disclaims copyright.
    if (c.copyright.length === 0 && !c.licence.includes("public-domain") && c.licence !== "blessing") problems.push(`${name}: no copyright line`);
    if (!/^https?:\/\//.test(c.source.url)) problems.push(`${name}: no source address`);
    if (c.texts.length === 0) problems.push(`${name}: no licence text`);
    for (const t of c.texts) {
      try {
        const text = readFileSync(join(dir, "texts", t.file), "utf8");
        if (text.trim().length < 100) problems.push(`${name}: licence text ${t.name} is empty`);
        texts.set(t.file, text);
      } catch {
        problems.push(`${name}: licence text ${t.name} (${t.file}) is missing`);
      }
    }
    if (c.package) {
      const { version } = JSON.parse(readFileSync(join(root, "node_modules", c.package, "package.json"), "utf8")) as { version: string };
      if (version !== c.version) problems.push(`${name}: installed ${version}, listed ${c.version}`);
    }
  }
  for (const group of GROUPS) if (!data.components.some((c) => c.group === group)) problems.push(`no component in group ${group}`);
  const ids = data.components.map(id);
  for (const i of ids) if (ids.indexOf(i) !== ids.lastIndexOf(i)) problems.push(`${i} is listed twice`);
  for (const file of readdirSync(join(dir, "texts"))) if (!texts.has(file)) problems.push(`texts/${file} belongs to no component`);
  if (problems.length > 0) throw new Error(`licence page:\n  ${problems.join("\n  ")}`);
  return { data, texts };
}

const PACKAGE = /^.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\/(.*)$/;

/** Modules of others that no component covers. Ids are those of the bundler. */
export function unlisted(modules: Iterable<string>, data: LicenceData): string[] {
  const packages = new Set(data.components.map((c) => c.package));
  const files = new Set(data.components.flatMap((c) => c.modules ?? []));
  const missing = new Set<string>();
  for (const module of modules) {
    const path = module.split("?")[0]!;
    // Virtual modules carry the name of the tool that adds them.
    const own = /^\0(?:.*\/)?(vite|rolldown)\//.exec(path);
    const m = PACKAGE.exec(path);
    if (own ? packages.has(own[1]!) : !m && !path.startsWith("\0")) continue;
    if (!m) missing.add(path.replace("\0", ""));
    // Directories with copies of other projects need an entry per file.
    else if (/(?:^|\/)(?:libs?|vendor|third[_-]party)\//.test(m[2]!) && m[1] === "three") {
      if (!files.has(`${m[1]}/${m[2]}`)) missing.add(`${m[1]}/${m[2]}`);
    } else if (!packages.has(m[1]!)) missing.add(m[1]!);
  }
  return [...missing];
}

const REPOSITORY = "https://github.com/maci0/ad5m-emulator";
const RELEASES = `${REPOSITORY}/releases/download/`;

function sourceLine(c: Component, packs: PublishedPacks): string {
  const file = c.source.file ?? c.source.url.split("/").at(-1)!;
  // component-list.ts renames "+", which GitHub does not keep.
  const copy = packs.sources.find((s) => s.name === file.replaceAll("+", "_"));
  const link = (url: string, text: string) => `<a href="${esc(url)}">${esc(text)}</a>`;
  return [
    // `from`: our archive is a changed copy of the one at the address.
    c.source.from ? `${esc(file)}, made from ${link(c.source.url, c.source.from)} (SHA-256 <code>${c.source.from_sha256}</code>); its REMOVED.tsv lists what was left out and why`
    : c.source.sha256 ? link(c.source.url, file) : link(c.source.url, c.source.url.replace("https://", "")),
    ...(c.source.path ? [`in it: <code>${esc(c.source.path)}</code>`] : []),
    ...(copy ? [link(`${RELEASES}${packs.release}/${copy.name}`, "our copy")] : []),
    ...(c.patches ? [`${c.patches} ${c.patches === 1 ? "patch" : "patches"} by Buildroot`] : []),
  ].join(", ") + (c.source.sha256 ? `<span class="hash">SHA-256 <code>${c.source.sha256}</code></span>` : "");
}

function section(c: Component, texts: Map<string, string>, packs: PublishedPacks): string {
  const list = (items: string[]) => `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`;
  const row = (name: string, value: string) => `<dt>${name}</dt><dd>${value}</dd>`;
  return `<section id="${id(c)}" class="part">
<h3>${esc(c.name)} <span>${esc(c.version)}</span></h3>
<dl>
${row("Licence", esc(c.licence))}
${c.systems ? row("In the files for", c.systems.map((s) => esc(SYSTEMS[s] ?? s)).join(", ")) : ""}
${c.contains.length ? row("Contains", list(c.contains)) : ""}
${c.copyright.length ? row("Copyright", list(c.copyright)) : ""}
${row("Source", sourceLine(c, packs))}
${c.changes ? row("Changed by us", `<ul>${c.changes.map((x) => `<li>${esc(x.what)}, see <a href="${REPOSITORY}/blob/main/${esc(x.path)}">${esc(x.path)}</a></li>`).join("")}</ul>`) : ""}
${c.note ? row("Note", esc(c.note)) : ""}
</dl>
${c.texts.map((t) => `<details><summary>${esc(t.name)}</summary><pre>${esc(texts.get(t.file)!)}</pre></details>`).join("\n")}
</section>`;
}

/** What a visitor has to know about a group before its list. */
function intro(group: Group, packs: PublishedPacks, forgeX: boolean): string {
  if (group === "page") return "Loaded with every visit.";
  if (group === "qemu") {
    return packs.sources.some((s) => s.name.startsWith("qemu-"))
      ? "QEMU with the emulated printer, the libraries inside its WebAssembly file, and the start program of the extruder board."
      : "QEMU with the emulated printer, the libraries inside its WebAssembly file, and the start program of the extruder board. It is not part of this site yet.";
  }
  if (group === "boot") {
    return `Starts the emulated printer when no full dump is loaded. It does not work on a real printer.${packs.packs.length > 0 ? "" : " It is not part of this site yet."}`;
  }
  if (group === "local") {
    return `Only in the file ad5m-emulator for download, which also has the page in it. As a whole that file is under the GNU GPL, version 3 or later: parts of Bun are under the Apache License 2.0, which does not go with version 2. Our own source stays under version 2 or later.${packs.release ? "" : " The file is not published yet."}`;
  }
  if (group === "forge-x") {
    return `Another firmware for the printer, made by Alexander K and others, not by us. ${forgeX
      ? "This site has an unchanged copy of its release, by permission of its author, and loads it only when you ask for it on the stick."
      : "This site has no copy of it at the moment: you download it from its release."} Not all of it is open source.`;
  }
  if (group === "native") {
    return "Only for the program ad5m-emulator, which downloads it: QEMU with the emulated printer as programs of their own, with these libraries linked in.";
  }
  if (group === "native-port") {
    return "The same programs for other systems, in the versions of ad5m-emulator that bring them.";
  }
  return packs.packs.length > 0
    ? "Open software on the emulated printer's storage. FlashForge's own software is not in it: it comes from the firmware package that you choose."
    : "Open software for the emulated printer's storage. It is not part of this site yet.";
}

/** `forgeX`: this site has the package of Forge-X. */
export function render(data: LicenceData, texts: Map<string, string>, packs: PublishedPacks, forgeX = false): string {
  const of = (group: Group) => data.components.filter((c) => c.group === group);
  const release = packs.release ? `${RELEASES.replace("download/", "tag/")}${packs.release}` : null;
  return `<section class="intro">
<h2>Credits</h2>
<ul>${data.credits.map((c) => `<li>${esc(c.text)}</li>`).join("")}</ul>
<h2>Source code</h2>
<p>Every component below links its source archive. ${release
    ? `Copies of the archives, with our patches and build scripts, are in <a href="${esc(release)}">release ${esc(releaseName(packs.release!))}</a>.`
    : "Copies of the archives will be in the release that holds the base system and the emulator."} The scripts and our own code are in the <a href="https://github.com/maci0/ad5m-emulator">repository</a>.</p>
<p>Some projects have many authors. The lists name the holders in the licence texts and main source files; the archives name all of them.</p>
</section>
${GROUPS.map((g) => `<section class="group">
<h2 id="${g}">${TITLES[g]}</h2>
<p>${intro(g, packs, forgeX)}</p>
<table><thead><tr><th scope="col">Component</th><th scope="col">Version</th><th scope="col">Licence</th></tr></thead><tbody>
${of(g).map((c) => `<tr><th scope="row"><a href="#${id(c)}">${esc(c.name)}</a></th><td>${esc(c.version)}</td><td>${esc(c.licence)}</td></tr>`).join("\n")}
</tbody></table>
${of(g).map((c) => section(c, texts, packs)).join("\n")}
</section>`).join("\n")}`;
}

const MARK = "<!-- licences -->";

/** Fails the build when a chunk holds unlisted code of others. For the page and its workers. */
export function bundledParts(root: string): Plugin {
  return {
    name: "licence-bundled-parts",
    apply: "build",
    generateBundle(_, bundle) {
      const { data } = load(join(root, "src/licences"), root);
      const modules = Object.values(bundle).flatMap((f) => (f.type === "chunk" ? Object.keys(f.modules) : []));
      const missing = unlisted(modules, data);
      if (missing.length > 0) this.error(`not on the licence page: ${missing.join(", ")}`);
    },
  };
}

export function licencePage(root: string): Plugin {
  return {
    name: "licence-page",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        if (!ctx.filename.endsWith("/licences.html")) return html;
        const { data, texts } = load(join(root, "src/licences"), root);
        const packs = JSON.parse(readFileSync(join(root, "src/disk/published-packs.json"), "utf8")) as PublishedPacks;
        if (!html.includes(MARK)) throw new Error(`licences.html has no ${MARK}`);
        // A function, since the texts contain "$&".
        return html.replace(MARK, () => render(data, texts, packs, Boolean(process.env.VITE_FORGE_X)));
      },
    },
  };
}
