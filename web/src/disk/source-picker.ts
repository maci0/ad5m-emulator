// The firmware source picker: a self-contained component that turns the
// visitor's choice into a disk for the VM. The page places the container and
// starts and stops the machine; styles use the variables of tokens.css.
// SPDX-License-Identifier: GPL-2.0-or-later

import "./source-picker.css";
import type { Trouble } from "../fetch-bytes";
import { createPicker, type Firmware, type Picker, type PickerOptions, type PickerState, type Way } from "./source-state";

export type { PickedDisk } from "./recipe-disk";
export type { FirmwareRef, PickerOptions } from "./source-state";

/** A button that starts the stopped machine again. */
export interface Again {
  text: string;
  go: () => void;
}

/** "switched off": by its own firmware. The machine is still there, and its power button starts it. */
export type MachinePower = "starting" | "on" | "switched off";

export interface SourcePicker {
  readonly picker: Picker;
  /** What stands in the container. Its `data-phase` is that of the picker; `data-runs` while the machine runs. */
  readonly root: HTMLElement;
  /** PickerOptions.about has something new to say. */
  refresh(): void;
  /** How far the machine is that was made from the source. Until the first call there is none. `software`: the version on its disk, if known. `forgeX`: that of Forge-X on it. */
  power(now: MachinePower, software?: string | null, forgeX?: string | null): void;
  /** The machine ended by itself or did not start: tells why and offers what comes next. The first call counts. */
  stopped(title: string, why: string, again: Again | null): void;
  /** Cancels, stops the machine through onRelease, deletes copies and empties the container. */
  dispose(): Promise<void>;
}

type Child = Node | string;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

function size(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

const percent = (done: number, total: number): number => (total > 0 ? Math.floor((done / total) * 100) : 0);

/** `offered` are those of `listed`, newest first, whose files were found. */
export function versionName(version: string, offered: readonly { version: string }[], listed: readonly { version: string }[]): string {
  return offered.length > 1 && version === listed[0]?.version ? `${version}, newest` : version;
}

let instances = 0;

export function mountSourcePicker(container: HTMLElement, options: PickerOptions): SourcePicker {
  const picker = createPicker(options);
  const id = `source-picker-${++instances}`;
  let way: Way = "official";
  let version = "";

  // The choice is built once per list of firmware, so that what the visitor
  // selected survives an attempt.
  let choice: { view: HTMLElement; error: HTMLElement; refresh(): void; focus(): void } | null = null;

  const heading = h("h2", { id, tabIndex: -1 }, "Start the real firmware");
  const body = h("div", { className: "sp-view" });
  const status = h("p", { className: "sr" });
  status.setAttribute("role", "status");
  const root = h("section", { className: "source-picker" }, heading, body, status);
  root.setAttribute("aria-labelledby", id);
  container.append(root);

  const quiet = (...text: Child[]) => h("p", { className: "sp-quiet" }, ...text);
  const button = (text: string, onclick: () => void) => h("button", { type: "button", onclick }, text);
  /** The button that leads on. The page fills one of them. */
  const lead = <E extends HTMLElement>(e: E, on = true): E => {
    e.classList.toggle("go", on);
    return e;
  };
  const buttons = (...all: HTMLElement[]) => h("div", { className: "sp-buttons" }, ...all);

  function filePicker(text: string, accept: string, open: (file: File) => void): HTMLElement {
    const input = lead(h("input", { type: "file", accept }));
    input.onchange = () => {
      const file = input.files?.[0];
      // Choosing the same file again must fire another change event.
      if (file) open(file);
      input.value = "";
    };
    return h("label", {}, text, input);
  }

  function buildChoice(): NonNullable<typeof choice> {
    const all = picker.firmware();
    version = all.some((f) => f.version === version) ? version : (all[0]?.version ?? "");
    const packageSize = (v: string) => size(all.find((f) => f.version === v)?.recipe.ota.size ?? 0);
    const start = lead(button("", () => void picker.download(version, keep.checked)));
    const keep = h("input", { type: "checkbox", checked: picker.stored() !== null });
    const keepNote = quiet();
    keepNote.id = `${id}-keep`;
    keep.setAttribute("aria-describedby", keepNote.id);
    const keepBox = h("div", {}, h("label", { className: "sp-check" }, keep, "Keep the package in this browser for the next visit"), keepNote);
    const storedText = h("p");
    const storedBox = h("div", { className: "sp-stored" }, storedText, button("Delete the stored package", () => {
      void picker.forget().then(() => {
        keep.checked = false;
        say("The stored package was deleted.");
        start.focus();
      });
    }));
    const select = h("select", {}, ...all.map((f) => h("option", { value: f.version }, versionName(f.version, all, options.firmware))));
    const loads = quiet();
    const about = quiet();
    const refresh = () => {
      const recipe = all.find((f) => f.version === version)?.recipe;
      const total = recipe?.ota.size ?? 0;
      const missing = total - picker.storedBytes(version);
      if (recipe) loads.textContent = loadsText(recipe, missing === 0);
      about.textContent = options.about?.(version) ?? "";
      about.hidden = about.textContent === "";
      start.textContent = missing > 0 ? `Download ${size(missing)} and start` : `Start with firmware ${version}`;
      const stored = picker.stored();
      storedBox.hidden = stored === null;
      if (stored) {
        const whole = stored.bytes === stored.total;
        storedText.textContent = whole
          ? `Stored in this browser: firmware ${stored.version}, ${size(stored.total)}.`
          : `Stored in this browser: ${size(stored.bytes)} of ${size(stored.total)} of firmware ${stored.version}. A download continues from there.`;
      }
      keepBox.hidden = !picker.canKeep() || missing === 0;
      const replaces = stored && stored.version !== version ? ` It replaces the stored firmware ${stored.version}.` : "";
      keepNote.textContent = `This stores FlashForge's update package (${size(total)}) and nothing else. You can delete it here.${replaces}`;
    };
    select.value = version;
    select.onchange = () => {
      version = select.value;
      refresh();
    };
    refresh();

    const links = all.flatMap((f) => {
      const source = f.recipe.ota.sources.find((s) => s.kind === "vendor");
      return source ? [h("a", { href: source.url, rel: "noreferrer" }, `Download ${f.version} from FlashForge (${packageSize(f.version)})`)] : [];
    });

    const ways: [Way, string, Child[]][] = [
      ["official", "Official firmware", [
        all.length > 1 ? h("label", {}, "Version", select) : h("p", {}, `Version ${version}`),
        about,
        loads,
        storedBox,
        keepBox,
        start,
      ]],
      ["package", "Official firmware from a file", [
        h("p", {}, "Use an update package you have already downloaded. It is checked before the printer starts."),
        ...links.map((a) => h("p", {}, a)),
        filePicker("Update package (.tgz)", ".tgz,.gz,application/gzip", (f) => void picker.openPackage(f)),
      ]],
      ["image", "Image of your own printer", [
        h("p", {}, "Use a complete copy of your printer's internal storage (eMMC), as a raw image or .gz."),
        quiet("The image stays in this browser and is not uploaded. The file is never changed. What the printer writes to its disk is kept in this browser."),
        filePicker("eMMC image", ".img,.bin,.raw,.dd,.gz", (f) => void picker.openImage(f)),
      ]],
    ];

    const lost = picker.packsError();
    const reload = () => (lost?.gone ? button("Reload the page", () => location.reload()) : button("Try again", () => void picker.load()));
    if (picker.packs() !== "ready") {
      const error = h("p", { className: "sp-error", hidden: true });
      error.setAttribute("role", "alert");
      const [, title, content] = ways[2]!;
      const part = h("div", { className: "sp-body sp-only" }, ...content);
      const why = lost
        ? `The official firmware cannot be offered now. ${lost.why}`
        : "The official firmware is not offered yet, because the open-source files it needs beside it are not published yet.";
      if (lost) lead(part.querySelector("input")!, false);
      return {
        view: h("div", { className: "sp-view" }, h("p", {}, why), ...(lost ? [buttons(lead(reload()))] : []), error, h("h3", {}, title), part),
        error,
        refresh: () => {},
        focus: () => part.querySelector("input")?.focus(),
      };
    }

    // The others are offered all the same.
    const missing = lost ? [h("p", {}, `Firmware ${lost.versions.join(" and ")} cannot be offered now. ${lost.why}`), buttons(reload())] : [];
    const radios: HTMLInputElement[] = [];
    const bodies: HTMLElement[] = [];
    const update = () => {
      ways.forEach(([name], i) => {
        radios[i]!.checked = name === way;
        bodies[i]!.hidden = name !== way;
      });
    };
    const fields = ways.map(([name, title, content], i) => {
      const radio = h("input", { type: "radio", name: `${id}-way` });
      radio.onchange = () => {
        way = name;
        error.hidden = true;
        update();
      };
      radios.push(radio);
      const part = h("div", { className: "sp-body" }, ...content);
      part.id = `${id}-${i}`;
      bodies.push(part);
      return h("div", { className: "sp-way" }, h("label", { className: "sp-pick" }, radio, title), part);
    });
    const error = h("p", { className: "sp-error", hidden: true });
    error.setAttribute("role", "alert");
    const set = h("fieldset", { className: "sp-ways" }, h("legend", { className: "sr" }, "Where the firmware comes from"), ...fields);
    update();
    return {
      view: h("div", { className: "sp-view" }, h("p", {}, "Choose the firmware the printer runs."), ...missing, error, set),
      error,
      refresh,
      focus: () => (way === "official" ? start : bodies[ways.findIndex(([name]) => name === way)]?.querySelector("input"))?.focus(),
    };
  }

  /** One running step. Kept while the phase lasts, so focus stays on Cancel. */
  function buildStep(cancelText: string) {
    const title = h("p", { id: `${id}-step` });
    const bar = h("progress");
    bar.setAttribute("aria-labelledby", title.id);
    const amount = h("p", { className: "sp-amount" });
    const detail = quiet();
    const cancel = button(cancelText, () => picker.cancel());
    const again = lead(button("Try again", () => picker.again()));
    const trouble = h("p", { className: "sp-error", hidden: true });
    trouble.setAttribute("role", "alert");
    const waits = quiet();
    again.hidden = waits.hidden = true;
    body.replaceChildren(title, bar, amount, trouble, waits, detail, buttons(again, cancel));
    return {
      cancel,
      /** What keeps the download from going on. */
      hinder(t: Trouble | null) {
        const stopped = t !== null && t.state !== "again";
        const had = document.activeElement === again;
        trouble.textContent = stopped ? t.text : "";
        waits.textContent = t && !stopped ? t.text : "";
        trouble.hidden = again.hidden = !stopped;
        waits.hidden = !t || stopped;
        if (had && !stopped) cancel.focus();
      },
      show(text: string, done: number, total: number, more: string, unpacking: boolean) {
        title.textContent = text;
        if (total > 0) {
          bar.max = total;
          bar.value = done;
        } else bar.removeAttribute("value");
        // Of a .gz only the share is known, not the unpacked size so far.
        const share = `${percent(done, total)} %`;
        amount.textContent = unpacking ? share : `${size(done)} of ${size(total)}, ${share}`;
        amount.hidden = total === 0;
        detail.textContent = more;
        detail.hidden = more === "";
      },
    };
  }
  let step: ReturnType<typeof buildStep> | null = null;
  let said = "";
  let lastPhase: PickerState["phase"] | null = null;
  let ended: { title: string; why: string; again: Again | null } | null = null;
  let power: "none" | MachinePower = "none";
  let software: string | null = null;
  let forgeX: string | null = null;

  function say(text: string): void {
    if (text === said) return;
    said = text;
    status.textContent = text;
  }

  function render(state: PickerState): void {
    const entered = state.phase !== lastPhase;
    const previous = lastPhase;
    lastPhase = root.dataset["phase"] = state.phase;
    // Take the focus along only if it was in here, and not on the first view.
    const hadFocus = root.contains(document.activeElement);
    const moveTo = (target: { focus(): void } | null | undefined) => {
      if (entered && hadFocus) target?.focus();
    };
    const running = ["connect", "download", "check", "unpack"].includes(state.phase);
    heading.textContent = state.phase !== "ready" ? "Start the real firmware" : ended ? ended.title : "Real firmware";
    if (!running) step = null;
    if (state.phase !== "ready") {
      ended = null;
      power = "none";
    }
    const started = power === "on" || power === "switched off";
    root.toggleAttribute("data-runs", started && !ended);

    switch (state.phase) {
      case "loading":
        body.replaceChildren(quiet("Looking for available firmware."), ...(state.trouble ? [quiet(state.trouble.text)] : []));
        choice = null;
        moveTo(heading);
        return;
      case "unavailable": {
        const text = "The real firmware is not available here yet. Until it is, this page shows a simulated printer.";
        body.replaceChildren(h("p", {}, text));
        say(text);
        moveTo(heading);
        return;
      }
      case "choose": {
        choice ??= buildChoice();
        choice.refresh();
        if (choice.view.parentNode !== body) body.replaceChildren(choice.view);
        const refused = state.error !== null && (previous !== "choose" || choice.error.textContent !== state.error);
        choice.error.hidden = state.error === null;
        choice.error.textContent = state.error ?? "";
        // The alert speaks for a refusal.
        if (entered) say(state.error !== null || previous === "loading" ? "" : previous === "ready" ? "The printer is off. Choose a firmware." : "Cancelled. Choose a firmware.");
        moveTo(choice);
        // After the focus, which stays with the file field below it.
        if (refused) choice.error.scrollIntoView({ block: "nearest" });
        return;
      }
      case "confirm": {
        const free = state.free === undefined ? "" : ` ${size(state.free)} are free.`;
        const text = `This image is compressed. Unpacking it takes ${size(state.needed)} of this browser's storage.${free}`;
        const go = lead(button(`Unpack ${size(state.needed)} and start`, () => void picker.confirm()));
        body.replaceChildren(
          h("p", {}, text),
          quiet("The unpacked copy is deleted when you choose another firmware, or on your next visit. A raw image needs no storage."),
          buttons(go, button("Cancel", () => picker.cancel())),
        );
        say(text);
        moveTo(go);
        return;
      }
      case "ready": {
        if (ended) {
          const { why, again } = ended;
          const change = button(again ? "Choose another firmware" : "Choose the firmware again", () => void picker.change());
          const first = lead(again ? button(again.text, again.go) : change);
          body.replaceChildren(h("p", {}, why), again ? buttons(first, change) : buttons(change));
          say(why);
          if (hadFocus) first.focus();
          return;
        }
        const image = state.way === "image";
        // Another version was installed from a stick.
        const updated = !image && power !== "none" && software !== null && software !== state.version;
        const version = updated ? software : state.version;
        const mod = power !== "none" && forgeX !== null ? ` with Forge-X ${forgeX}` : "";
        const now = power === "none" ? `${image ? "The image of your printer" : `Firmware ${version}`} is ready.`
          : power === "switched off" ? `The printer with ${image ? "your image" : `firmware ${version}`}${mod === "" ? "" : ` and Forge-X ${forgeX}`} is switched off.`
          : `${image ? "The firmware of your image" : `Firmware ${version}`}${mod} ${power === "on" ? "runs" : "is starting"}.`;
        const what = `${now}${updated ? ` The printer was delivered with ${state.version}.` : ""}`;
        const origin =
          state.way === "official" ? officialOrigin(state)
          : state.way === "package" ? "Your file matches the official package."
          : "Your image stays in this browser and is not uploaded.";
        const change = button("Stop and choose another firmware", () => {
          const lost = started ? options.leaving?.() : undefined;
          if (lost === undefined) return void picker.change();
          const stay = button("Keep it running", () => {
            question.replaceWith(row);
            change.focus();
          });
          const question = h("div", { className: "question" }, h("p", {}, lost), stay, button("Switch it off", () => void picker.change()));
          row.replaceWith(question);
          // Not on the button that stops it.
          stay.focus();
        });
        const row = buttons(change);
        body.replaceChildren(
          h("p", {}, what),
          // Of a machine that runs, the page tells more about its disk.
          quiet(started || options.keeps?.() === false ? origin : `${origin} What the printer writes to its disk is kept in this browser.`),
          row,
        );
        say(what);
        if (hadFocus) change.focus();
        return;
      }
      default: {
        const first = step === null;
        step ??= buildStep("Cancel");
        const { text, done, total, detail } = describe(state);
        step.show(text, done, total, detail, state.phase === "unpack");
        step.hinder(state.phase === "download" || state.phase === "connect" ? state.trouble : null);
        // Quarters, so a screen reader is not flooded.
        const quarter = Math.floor(percent(done, total) / 25) * 25;
        say(`${text}${quarter > 0 ? ` ${quarter} %.` : ""}`);
        if (first && hadFocus) step.cancel.focus();
      }
    }
  }

  function officialOrigin({ source, reused, keep }: Extract<PickerState, { phase: "ready" }>): string {
    if (!source) return "It was stored in this browser, and every part matches the official package.";
    const from = reused ? `Part of it was stored in this browser, the rest came from ${sourceName(source)}` : `It came from ${sourceName(source)}`;
    const copy = keep === "kept" ? " A copy stays in this browser for your next visit, unless this is a private window." : keep === "failed" ? " This browser could not keep a copy." : "";
    return `${from}, and every part matches the official package.${copy}`;
  }

  /** What a start loads. The button tells the size of the package. */
  function loadsText({ ota, base }: Firmware["recipe"], stored: boolean): string {
    if (ota.sources.every((s) => s.kind === "local")) {
      return "FlashForge's update package, which the page checks, the open software and the emulator all come from this computer, not from the internet.";
    }
    const { machineBytes } = options;
    // Only the parts of the pack that the machine reads are loaded.
    const rest = machineBytes === undefined ? "The rest comes" : `Up to ${size(base.pack_size + machineBytes).replace(" ", "\u00a0")} more come`;
    return `The page ${stored ? "checks the stored update package" : "fetches FlashForge's update package and checks it"}. ${rest} from this site: open software and the emulator.`;
  }

  function sourceName(source: { kind: string } | null): string {
    if (source?.kind === "local") return "this computer";
    return source?.kind === "vendor" ? "FlashForge's server" : "a public firmware archive on GitHub";
  }

  function describe(state: Extract<PickerState, { phase: "connect" | "download" | "check" | "unpack" }>) {
    switch (state.phase) {
      case "connect":
        return { text: `Looking for a server with firmware ${state.version}.`, done: 0, total: 0, detail: "" };
      case "download": {
        const why = state.vendorRefused ? "FlashForge's own server did not give this page the file, so an unchanged copy is used. " : "";
        return {
          text: `Downloading firmware ${state.version} from ${sourceName(state.source)}.`,
          done: state.done,
          total: state.total,
          detail: `${why}Every part is checked against the official package's checksums (SHA-256).`,
        };
      }
      case "check":
        return state.way === "package"
          ? { text: "Checking your file against the official package.", done: state.done, total: state.total, detail: "" }
          : state.way === "official"
          ? { text: "Checking the stored package.", done: state.done, total: state.total, detail: "" }
          : { text: "Checking the image.", done: 0, total: 0, detail: "" };
      case "unpack":
        return { text: "Unpacking the image.", done: state.done, total: state.total, detail: "It stays in this browser and is not uploaded. This can take a few minutes." };
    }
  }

  picker.subscribe(render);
  void picker.load();

  return {
    picker,
    root,
    refresh: () => choice?.refresh(),
    power(now, on = null, mod = null) {
      if ((power === now && software === on && forgeX === mod) || picker.state().phase !== "ready") return;
      power = now;
      software = on;
      forgeX = mod;
      render(picker.state());
    },
    stopped(title, why, again) {
      if (ended) return;
      ended = { title, why, again };
      render(picker.state());
    },
    async dispose() {
      await picker.dispose();
      root.remove();
    },
  };
}
