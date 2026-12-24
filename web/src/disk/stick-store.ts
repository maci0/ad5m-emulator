// The visitor's USB stick: files and folders, or one whole image in their
// place. It lasts in this browser, in the origin private file system: one file
// per content, named by a number and never changed, and index.json, which says
// what is on the stick. A change writes contents first and the index after
// them, so a full browser or a closed page leaves the stick as it was.
// SPDX-License-Identifier: GPL-2.0-or-later

import { LENT } from '../vm/disk-store';
import { FatError, type FatVolume } from './fat32';
import { buildUsbStick, dosTime, MAX_STICK, nameKey, STICK_BYTES, StickError, type StickFile, type StickImage, stickName, type UsbImage } from './usb-stick';

export interface StickEntry {
  /** With slashes, as on the stick. */
  path: string;
  folder: boolean;
  size: number;
  /** ms, 0 for a folder. */
  modified: number;
}
interface Node extends StickEntry { id: number; data: Blob }

/** Where contents lie. The methods may reject with a QuotaExceededError. */
export interface StickPlace {
  index(): Promise<string | null>;
  setIndex(text: string): Promise<void>;
  get(id: number): Promise<Blob>;
  put(id: number, data: Blob): Promise<Blob>;
  ids(): Promise<number[]>;
  remove(id: number): Promise<void>;
  /** At once, so that a page that closes right after it does not lose it. */
  plugged: boolean;
  /** Likewise. */
  lent: string | null;
}

/** What the printer has changed, as paths. `unread` could not be taken over; the stick has them as before, if it had them. */
export interface Changed { written: string[]; deleted: string[]; unread: string[] }

export interface WholeImage { name: string; size: number }

const DIRECTORY = 'ad5m-stick';
const INDEX = 'index.json';
const LOCK = 'ad5m-stick';
const PLUGGED = 'ad5m-stick-plugged';
/** A tab that was closed gives the stick back a moment after another one is shown. */
const GIVEN_BACK_MS = 3000;
const OWN = 'This tab has a stick of its own, which is gone when the page is closed.';
const ELSEWHERE = `Your stored stick is in use in another tab. ${OWN}`;

const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const base = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const join = (folder: string, name: string) => (folder === '' ? name : `${folder}/${name}`);
const key = nameKey;
const within = (path: string, folder: string) => folder === '' || key(path).startsWith(`${key(folder)}/`);
/** Names as they will be on the stick. */
const clean = (path: string) => path.split('/').filter((p) => p !== '' && p !== '.' && p !== '..').map(stickName).join('/');

/** What lies directly in `folder`: folders first, by name. */
export const listOf = (entries: readonly StickEntry[], folder: string): StickEntry[] =>
  entries.filter((e) => key(parent(e.path)) === key(folder))
    .sort((a, b) => Number(b.folder) - Number(a.folder) || a.path.localeCompare(b.path, 'en', { numeric: true }));

export class StickStore {
  private nodes = new Map<string, Node>();
  private whole: Node | null = null;
  private built: StickImage | null = null;
  private last = 0;
  private wish = false;
  private mark: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  /** `elsewhere`: another tab has the stored stick, see look(). */
  constructor(private place: StickPlace | null, private why: string | null, readonly elsewhere = false) {}

  /** null, or why the stick ends with this page. */
  get lasting(): string | null { return this.why; }

  /** The stick of this browser. Another tab may have it; then this one gets an empty stick of its own. */
  static async open(): Promise<StickStore> {
    const why = 'This window does not let the page store anything, so the stick is gone when the page is closed.';
    try {
      if ('locks' in navigator) {
        const place = await opfs();
        const free = await lock();
        if (!free) return new StickStore(null, ELSEWHERE, true);
        return await StickStore.from(place).catch((e: unknown) => {
          free();
          throw e;
        });
      }
    } catch (e) {
      console.warn('The stored USB stick cannot be opened:', e);
    }
    return new StickStore(null, why);
  }

  static async from(place: StickPlace): Promise<StickStore> {
    const store = new StickStore(place, null);
    await store.load(place);
    return store;
  }

  /**
   * Where another tab had the stored stick: whether it still has. If not, this tab takes it, unless its own stick was
   * used. Returns whether anything is different now. Only for a tab that the visitor looks at: another one could take the
   * stick from a page that is loaded again.
   */
  async look(waitMs = GIVEN_BACK_MS): Promise<boolean> {
    if (!this.elsewhere || this.why === null) return false;
    const free = await lock(waitMs);
    return this.exclusive(async () => {
      const before = this.why;
      // Taken by an earlier call.
      if (before === null) return false;
      const used = this.nodes.size > 0 || this.whole !== null || this.wish;
      if (free && !used) {
        // Read as a whole first: what is missing here would be deleted there by the next change.
        const stored = await opfs().then((place) => StickStore.from(place)).catch((e: unknown) => {
          free();
          throw e;
        });
        ({ place: this.place, nodes: this.nodes, whole: this.whole, last: this.last, mark: this.mark } = stored);
        this.built = null;
        this.why = null;
        // It was in the port of the other tab's printer.
        this.setPlugged(false);
      } else {
        free?.();
        this.why = free ? `Your stored stick is free again, because the tab that used it was closed. Reload the page to get it. ${OWN}` : ELSEWHERE;
      }
      return this.why !== before;
    });
  }

  private async load(place: StickPlace): Promise<void> {
    const ids = await place.ids();
    this.last = Math.max(0, ...ids);
    const text = await place.index();
    // An empty stick can be in the port too.
    this.wish = place.plugged;
    this.mark = place.lent;
    if (text === null) return;
    const { whole, entries } = parseIndex(text);
    const there = new Set(ids);
    const node = async (e: IndexEntry): Promise<Node | null> => {
      if (e.folder) return { ...e, id: 0, data: new Blob() };
      const data = there.has(e.id) ? await place.get(e.id) : null;
      return data?.size === e.size ? { ...e, data } : null;
    };
    for (const e of entries) {
      const n = await node(e);
      if (n) this.nodes.set(key(n.path), n);
      // The image is not that of the lent copy any more.
      else this.lend(null);
    }
    this.whole = whole && await node(whole);
    await this.sweep();
  }

  /** The visitor wants it in the port. */
  get plugged(): boolean { return this.wish; }
  /** Names the copy that a machine got, until what it wrote is taken over or the files change here. */
  get lent(): string | null { return this.mark; }
  /** The image that stands in place of the files, or null. */
  get image(): WholeImage | null { return this.whole && { name: this.whole.path, size: this.whole.size }; }
  /** Files and folders, also while an image stands in their place. */
  get entries(): readonly StickEntry[] { return [...this.nodes.values()]; }
  /** Bytes of the contents in this browser. */
  get stored(): number { return [...this.nodes.values(), ...(this.whole ? [this.whole] : [])].reduce((n, e) => n + e.size, 0); }
  get size(): number { return this.whole?.size ?? STICK_BYTES; }
  /** Room for files, or null for a whole image. A stick from before MAX_FOLDER that is over it has none. */
  get free(): number | null {
    if (this.whole) return null;
    try {
      return this.files().free;
    } catch (e) {
      if (e instanceof StickError) return 0;
      throw e;
    }
  }

  /** For the port. Throws StickError if the files do not go on a stick. */
  usb(): UsbImage {
    return this.whole ? { blob: this.whole.data, size: this.whole.size } : this.files();
  }

  /** The content of a file, or null. */
  content(path: string): Blob | null {
    const n = this.nodes.get(key(path));
    return n && !n.folder ? n.data : null;
  }

  setPlugged(on: boolean): void {
    this.wish = on;
    if (this.place) this.place.plugged = on;
  }

  lend(mark: string | null): void {
    this.mark = mark;
    if (this.place) this.place.lent = mark;
  }

  /**
   * Take over what the printer has written: `volume` is the stick with the present files after its use.
   * Files count as unchanged with the same size and time. Where the volume is damaged, nothing is deleted.
   */
  take(volume: FatVolume): Promise<Changed> {
    return this.exclusive(async () => {
      const changed: Changed = { written: [], deleted: [], unread: [...volume.damaged] };
      const next = new Map(this.nodes);
      const seen = new Set<string>();
      let bytes = 0;
      const drop = (path: string) => {
        for (const [k, e] of next) if (k === key(path) || within(e.path, path)) next.delete(k);
      };
      for (const e of volume.entries) {
        let path: string;
        try {
          path = clean(e.path);
        } catch {
          changed.unread.push(e.path);
          continue;
        }
        if (seen.has(key(path))) {
          changed.unread.push(e.path);
          continue;
        }
        seen.add(key(path));
        const old = next.get(key(path));
        if (old && old.folder === e.folder && (e.folder || (old.size === e.size && sameTime(old.modified, e.modified)))) continue;
        let data = new Blob();
        if (!e.folder) {
          // Damaged entries can name the same clusters many times.
          bytes += e.size;
          const parts: Blob[] = [];
          try {
            if (bytes > STICK_BYTES) throw new Error('more than the stick can hold');
            // As blobs, so that the browser can keep them outside of its memory.
            await volume.read(e, (d) => void parts.push(new Blob([d as Uint8Array<ArrayBuffer>])));
          } catch (why) {
            if (!(why instanceof FatError) && bytes <= STICK_BYTES) throw why;
            changed.unread.push(path);
            continue;
          }
          data = new Blob(parts);
        }
        if (old && old.folder !== e.folder) drop(path);
        this.folders(next, parent(path));
        next.set(key(path), {
          path: join(next.get(key(parent(path)))?.path ?? '', base(path)), folder: e.folder, size: data.size,
          modified: e.folder ? 0 : e.modified.getTime(), id: e.folder ? 0 : ++this.last, data,
        });
        changed.written.push(path);
      }
      if (changed.unread.length === 0) {
        for (const [k, e] of next) {
          if (seen.has(k)) continue;
          next.delete(k);
          changed.deleted.push(e.path);
        }
      }
      if (changed.written.length + changed.deleted.length > 0) await this.commit(next, this.whole);
      return changed;
    });
  }

  /** Puts files into `folder`; a file of the same name is replaced. Returns the paths. */
  add(files: readonly StickFile[], folder = ''): Promise<string[]> {
    return this.change(async (next, put) => {
      const paths: string[] = [];
      for (const f of files) {
        const path = clean(join(folder, f.name));
        if (path === '' || f.name.endsWith('/')) throw new StickError(`"${f.name}" cannot be used on a USB stick`);
        this.folders(next, parent(path));
        const old = next.get(key(path));
        if (old?.folder) throw new StickError(`There is a folder named ${path} on the stick`);
        next.set(key(path), put({ path: join(next.get(key(parent(path)))?.path ?? '', base(path)), folder: false, size: f.data.size, modified: (f.modified ?? new Date()).getTime() }, f.data));
        paths.push(next.get(key(path))!.path);
      }
      return paths;
    });
  }

  makeFolder(path: string): Promise<string> {
    return this.change(async (next) => {
      const name = clean(path);
      if (name === '') throw new StickError('A folder needs a name');
      if (next.has(key(name))) throw new StickError(`${name} is on the stick already`);
      this.folders(next, name);
      return name;
    });
  }

  /** With everything in the folders among them. */
  remove(paths: readonly string[]): Promise<void> {
    return this.change(async (next) => {
      const gone = new Set(paths.map(key));
      for (const k of [...next.keys()]) for (let at = k; at !== ''; at = parent(at)) if (gone.has(at)) next.delete(k);
    });
  }

  /** `name` without a path. Returns the new path. */
  rename(path: string, name: string): Promise<string> {
    return this.change(async (next) => {
      const node = next.get(key(path));
      if (!node) throw new StickError(`${path} is not on the stick any more`);
      if (name.includes('/')) throw new StickError('A name cannot have a slash in it');
      const to = join(parent(node.path), stickName(name));
      if (key(to) !== key(path) && next.has(key(to))) throw new StickError(`${to} is on the stick already`);
      const moved = [...next].filter(([k, e]) => k === key(path) || within(e.path, path));
      for (const [k] of moved) next.delete(k);
      for (const [, e] of moved) {
        const at = to + e.path.slice(node.path.length);
        next.set(key(at), { ...e, path: at });
      }
      return to;
    });
  }

  empty(): Promise<void> {
    return this.change(async (next) => next.clear());
  }

  /** An image in place of the files, which stay; null: the files again. */
  setImage(image: { name: string; data: Blob } | null): Promise<void> {
    return this.exclusive(async () => {
      if (image && (image.data.size === 0 || image.data.size % 512 !== 0)) throw new StickError(`${image.name} is not a raw image: its size is not a multiple of 512 bytes`);
      const node = image && { path: image.name, folder: false, size: image.data.size, modified: 0, id: ++this.last, data: image.data };
      await this.commit(this.nodes, node);
    });
  }

  private files(): StickImage {
    return this.built ??= build(this.nodes);
  }

  private folders(next: Map<string, Node>, path: string): void {
    if (path === '') return;
    this.folders(next, parent(path));
    const there = next.get(key(path));
    if (there && !there.folder) throw new StickError(`There is a file named ${there.path} on the stick`);
    if (!there) next.set(key(path), { path: join(next.get(key(parent(path)))?.path ?? '', base(path)), folder: true, size: 0, modified: 0, id: 0, data: new Blob() });
  }

  /** `work` alters a copy. It counts only when all of it is stored. */
  private change<T>(work: (next: Map<string, Node>, put: (e: StickEntry, data: Blob) => Node) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      const next = new Map(this.nodes);
      const result = await work(next, (e, data) => ({ ...e, id: ++this.last, data }));
      // One that was stored with more can still lose files.
      if (next.size > MAX_STICK && next.size > this.nodes.size) throw new StickError(`Too many files for the USB stick: it takes ${MAX_STICK.toLocaleString('en')} files and folders`);
      await this.commit(next, this.whole);
      return result;
    });
  }

  private async commit(nodes: Map<string, Node>, whole: Node | null): Promise<void> {
    // Before anything is written: it may not fit on the stick.
    const built = nodes === this.nodes ? this.built : this.fitting(nodes);
    const old = new Set([...this.nodes.values(), ...(this.whole ? [this.whole] : [])].map((n) => n.id));
    if (this.place) {
      try {
        for (const n of [...nodes.values(), ...(whole ? [whole] : [])]) if (!n.folder && !old.has(n.id)) n.data = await put(this.place, n);
        await this.writeIndex(nodes, whole);
      } catch (e) {
        await this.sweep();
        throw named(e, 'QuotaExceededError')
          ? new StickError('This browser has no room for that. The stick is unchanged. Make room, for example by deleting files on this computer, the saved state or a kept package.')
          : named(e, 'NotFoundError') ? new StickError('The browser has deleted the stick together with the other data of this page. Reload the page to go on with an empty one.')
          : e;
      }
    }
    // A copy in a port is not that of these files any more.
    this.lend(null);
    // The stored contents are read from now on, not the visitor's files.
    this.nodes = nodes;
    this.whole = whole;
    this.built = built && this.place ? build(nodes) : built;
    await this.sweep();
  }

  /** null for a stick that was too full before and only loses files: that is the way out. */
  private fitting(nodes: Map<string, Node>): StickImage | null {
    try {
      return build(nodes);
    } catch (e) {
      if (e instanceof StickError && [...nodes].every(([k, n]) => this.nodes.get(k) === n)) return null;
      throw e;
    }
  }

  private async writeIndex(nodes: Map<string, Node>, whole: Node | null): Promise<void> {
    const plain = ({ path, folder, size, modified, id }: Node): IndexEntry => ({ path, folder, size, modified, id });
    const index: Index = { whole: whole && plain(whole), entries: [...nodes.values()].map(plain) };
    await this.place?.setIndex(JSON.stringify(index));
  }

  /** Deletes contents that nothing names. */
  private async sweep(): Promise<void> {
    if (!this.place) return;
    const used = new Set([...this.nodes.values(), ...(this.whole ? [this.whole] : [])].map((n) => n.id));
    try {
      for (const id of await this.place.ids()) if (!used.has(id)) await this.place.remove(id);
    } catch {
      // The next change tries again.
    }
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.queue.then(work);
    this.queue = mine.catch(() => {});
    return mine;
  }
}

const named = (e: unknown, name: string): boolean => e instanceof DOMException && e.name === name;

/** Tells a file of the visitor that is gone from a browser without room, for which Chromium has the same error. */
async function put(place: StickPlace, { id, data, path }: Node): Promise<Blob> {
  try {
    return await place.put(id, data);
  } catch (e) {
    if (!named(e, 'NotReadableError') && !named(e, 'NotFoundError')) throw e;
    if (!await data.slice(0, 1).arrayBuffer().then(() => true, () => false)) {
      throw new StickError(`${path} can no longer be read. The file was moved or changed after it was chosen. Choose it again.`);
    }
    throw named(e, 'NotReadableError') ? new DOMException('No room', 'QuotaExceededError') : e;
  }
}

const sameTime = (ms: number, then: Date): boolean => {
  const [a, b] = [dosTime(new Date(ms)), dosTime(then)];
  return a.date === b.date && a.time === b.time;
};

function build(nodes: Map<string, Node>): StickImage {
  const all = [...nodes.values()];
  return buildUsbStick(all.filter((n) => !n.folder).map((n) => ({ name: n.path, data: n.data, modified: new Date(n.modified) })), new Date(),
    { bytes: STICK_BYTES, folders: all.filter((n) => n.folder).map((n) => n.path) });
}

interface IndexEntry extends StickEntry { id: number }
interface Index { whole: IndexEntry | null; entries: IndexEntry[] }

/** What cannot be read counts as not there. */
function parseIndex(text: string): Index {
  const entry = (v: unknown): IndexEntry[] => {
    if (typeof v !== 'object' || v === null) return [];
    const { path, folder, size, modified, id } = v as Record<string, unknown>;
    return typeof path === 'string' && typeof folder === 'boolean' && typeof size === 'number' && typeof modified === 'number' && typeof id === 'number'
      ? [{ path, folder, size, modified, id }] : [];
  };
  try {
    const { whole, entries } = JSON.parse(text) as Record<string, unknown>;
    return { whole: entry(whole)[0] ?? null, entries: Array.isArray(entries) ? entries.flatMap(entry) : [] };
  } catch {
    return { whole: null, entries: [] };
  }
}

/** Keeps the stick for this page until it closes or calls the answer. null: another page has it, for as long as `waitMs`. */
function lock(waitMs = 0): Promise<(() => void) | null> {
  return new Promise((resolve, reject) => {
    void navigator.locks.request(LOCK, waitMs > 0 ? { signal: AbortSignal.timeout(waitMs) } : { ifAvailable: true }, (lock) => {
      if (lock) return new Promise<void>((free) => resolve(free));
      resolve(null);
      return undefined;
    }).catch((e: unknown) => (named(e, 'TimeoutError') ? resolve(null) : reject(e)));
  });
}

async function opfs(): Promise<StickPlace> {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(DIRECTORY, { create: true });
  const write = async (name: string, data: Blob | string) => {
    const handle = await dir.getFileHandle(name, { create: true });
    const out = await handle.createWritable();
    try {
      await out.write(data);
      // Only now does the content take the place of an earlier one.
      await out.close();
    } catch (e) {
      await out.abort().catch(() => {});
      throw e;
    }
    return handle.getFile();
  };
  return {
    async index() {
      try {
        return await (await (await dir.getFileHandle(INDEX)).getFile()).text();
      } catch (e) {
        if (e instanceof DOMException && e.name === 'NotFoundError') return null;
        throw e;
      }
    },
    setIndex: async (text) => void await write(INDEX, text),
    get: async (id) => (await dir.getFileHandle(String(id))).getFile(),
    put: (id, data) => write(String(id), data),
    async ids() {
      const found: number[] = [];
      for await (const name of dir.keys()) if (/^\d+$/.test(name)) found.push(Number(name));
      return found;
    },
    remove: (id) => dir.removeEntry(String(id)),
    get plugged() { return localStorage.getItem(PLUGGED) === 'yes'; },
    set plugged(on) {
      if (on) localStorage.setItem(PLUGGED, 'yes');
      else localStorage.removeItem(PLUGGED);
    },
    get lent() { return localStorage.getItem(LENT); },
    set lent(mark) {
      if (mark !== null) localStorage.setItem(LENT, mark);
      else localStorage.removeItem(LENT);
    },
  };
}
