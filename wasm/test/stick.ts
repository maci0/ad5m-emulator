// The USB stick whose writes the page keeps: what the guest wrote has to be
// with the page when the stick is out.
// Usage: bun wasm/test/stick.ts STATE DISK [PART ...]
//   STATE is a machine on its home screen with a root shell, written by
//   `KEEP=STATE bun wasm/test/printer.ts DISK X,Y`. BUILD and LIMIT as there.
//   write  files and folders on a stick of 8 GB; the volume has no damage and
//          the files are equal after the stick is out
//   pull   the stick goes during a write, past 4 GiB; every block whose write
//          the guest saw end is there
//   erase  WRITE SAME of 3 GiB across 4 GiB reads as zeros
//   plain  a page that does not ask gets no writes; the guest reads its own
//   many   PLUGS=24 sticks of changing sizes, each written to; threads
//   trim   without a stick: the eMMC takes an erase after a load and after a save
//   save   a machine saved with the stick in goes on reading and writing it
// Without PART all run one after another. Images go to .scratch/stick-PART.
// SPDX-License-Identifier: GPL-2.0-or-later
import { createHash } from 'node:crypto';
import { closeSync, ftruncateSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { loadavg } from 'node:os';
import { DiskChanges } from '../../web/src/disk/changes';
import { DEFAULT_ICOUNT } from '../../web/src/vm/ad5m';
import { memory, run } from './check-disk';
import { type Command, type Report, runVm } from './run';

const [state, disk, ...wanted] = process.argv.slice(2);
if (!state || !disk) throw new Error('usage: bun wasm/test/stick.ts STATE DISK [PART ...]');
const env = process.env;
const root = new URL('../..', import.meta.url).pathname;
const PYTHON = '/opt/Python-3.7.11/bin/python3.7';
/** As sold; past 32 bits. */
const LARGE = 8_004_304_896;
const MIB = 2 ** 20;
/** Start of the partition. */
const PART = MIB;
const md5 = (data: Uint8Array) => createHash('md5').update(data).digest('hex');
const FILE = 3_000_001;
const fileMd5 = md5(new Uint8Array(FILE).map((_, i) => (i * 31) >> 8));

/** One running machine. */
class Machine {
  output = '';
  log = '';
  last: Report | null = null;
  readonly exported = new Map<string, Uint8Array>();
  browser = 0;
  private command: Command | undefined;
  private waiting: { ok: (r: Report) => boolean; settle: (e?: Error) => void } | null = null;
  private ended: Error | null = null;

  report(r: Report): Command | 'stop' | undefined {
    this.output += r.console.replaceAll('\r', '');
    this.log += r.log;
    this.last = r;
    if (r.phase === 'error') this.end(new Error('QEMU stopped'));
    if (this.ended) return 'stop';
    const c = this.command;
    this.command = undefined;
    if (c) return c;
    try {
      if (this.waiting?.ok(r)) this.waiting.settle();
    } catch (e) {
      this.waiting?.settle(e instanceof Error ? e : new Error(String(e)));
    }
    return undefined;
  }
  end(why: Error): void {
    this.ended ??= why;
    this.waiting?.settle(why);
  }
  /** Give a command, then wait for a report that `ok` accepts. */
  do(command: Command | undefined, ok: (r: Report) => boolean): Promise<void> {
    if (this.ended) return Promise.reject(this.ended);
    this.command = command;
    return new Promise((resolve, reject) => {
      this.waiting = { ok, settle: (e) => { this.waiting = null; if (e) reject(e); else resolve(); } };
    });
  }
  /** What the shell command prints. */
  async shell(text: string): Promise<string> {
    this.output = '';
    await this.do({ do: 'type', text: `echo BE""GIN; ${text}; echo EN""D\n` }, () => /\nEND\n/.test(this.output));
    // The line itself can be echoed twice, by the terminal and by the shell.
    return this.output.slice(this.output.indexOf('\nBEGIN\n') + 7, this.output.lastIndexOf('END'));
  }
  usb(command: Command, wantedOutcome: string): Promise<void> {
    return this.do(command, (r) => {
      if (r.usb && !['plugged', 'unplugged'].includes(r.usb)) throw new Error(r.usb);
      return r.usb === wantedOutcome;
    });
  }
  async plug(bytes: number, keep = true): Promise<void> {
    await this.usb({ do: 'plug', name: 'square.gcode', size: FILE, bytes, keep }, 'plugged');
    const seen = await this.shell('for i in 1 2 3 4 5 6 7 8 9; do [ -b /dev/sda1 ] && break; sleep 1; done; cat /sys/block/sda/size');
    if (Number(seen) * 512 !== bytes) throw new Error(`the guest sees ${seen.trim()} sectors on a stick of ${bytes} bytes`);
  }
  async mount(): Promise<void> {
    // As mountDev() in firmwareExe, which may have it on /media already.
    const said = await this.shell(`mkdir -p /tmp/m; mount -t vfat -o codepage=936,iocharset=utf8 /dev/sda1 /tmp/m && md5sum /tmp/m/square.gcode`);
    if (!said.includes(fileMd5)) throw new Error(`the file on the stick: ${said}`);
  }
  async unplug(): Promise<void> {
    this.exported.clear();
    await this.usb({ do: 'unplug' }, 'unplugged');
    await this.shell('sleep 1; umount -l /tmp/m; umount -l /media; for i in 1 2 3 4 5; do [ -b /dev/sda ] || break; sleep 1; done 2>/dev/null');
    if ((await this.shell('[ -b /dev/sda ] || echo GO""NE')).trim() !== 'GONE') throw new Error('the guest keeps the stick');
  }
  async python(text: string): Promise<string> {
    // A console line holds 4095 bytes.
    return this.shell(`${PYTHON} -c "import base64;exec(base64.b64decode('${Buffer.from(text).toString('base64')}'))" 2>&1`);
  }
}

/** The stick as the page has it. */
class Stored {
  private constructor(private readonly image: Uint8Array, private readonly changes: DiskChanges, readonly bytes: number) {}
  static of(m: Machine, bytes: number): Stored {
    const [image, data, index] = ['stick', 'data', 'index'].map((n) => m.exported.get(n));
    if (!image || !data || !index) throw new Error('the page did not send the stick');
    return new Stored(image, new DiskChanges(memory(data), memory(index), bytes), bytes);
  }
  private readonly base = async (offset: number, length: number) => {
    const out = new Uint8Array(length);
    out.set(this.image.subarray(offset, offset + length));
    return out;
  };
  read(offset: number, length: number): Promise<Uint8Array> { return this.changes.read(offset, length, this.base); }
  /** Its partition as a sparse file. */
  async partition(path: string): Promise<void> {
    rmSync(path, { force: true });
    const to = openSync(path, 'w');
    ftruncateSync(to, this.bytes - PART);
    writeSync(to, this.image.subarray(PART), 0, this.image.length - PART, 0);
    for (const block of this.changes.blocks()) {
      if (block >= PART) writeSync(to, await this.read(block, 2048), 0, 2048, block - PART);
    }
    closeSync(to);
  }
}

const threads = (pid: number): number => {
  const parents = new Map<number, number[]>();
  for (const p of readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number)) {
    try {
      const parent = Number(readFileSync(`/proc/${p}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[1]);
      parents.set(parent, [...parents.get(parent) ?? [], p]);
    } catch { /* it ended */ }
  }
  const count = (p: number): number => {
    let own = 0;
    try { own = readdirSync(`/proc/${p}/task`).length; } catch { /* it ended */ }
    return (parents.get(p) ?? []).reduce((n, c) => n + count(c), own);
  };
  return count(pid);
};

/** The block `n` of 4 KiB that the guest writes in `pull` and `erase`. */
const pattern = (n: number) => { const b = new Uint8Array(4096).fill(n & 255); new DataView(b.buffer).setUint32(0, n, true); return b; };
const WRITE = `import os,struct
def block(n): return struct.pack('<I',n)+bytes([n&255])*4092
`;

const parts: Record<string, (m: Machine, out: string) => Promise<string>> = {
  async write(m, out) {
    await m.plug(LARGE);
    await m.mount();
    const sums = await m.shell('cd /tmp/m; mkdir -p new/deep; head -c 20000003 /dev/urandom > new/deep/Random.bin; head -c 70000 /dev/urandom > small.txt; ' +
      'dd if=/dev/zero of=zeros bs=1M count=64 2>/dev/null; rm square.gcode; cp small.txt gone; rm gone; sync; md5sum new/deep/Random.bin small.txt zeros; cd /');
    await m.unplug();
    const part = `${out}/part.img`;
    await Stored.of(m, LARGE).partition(part);
    // Pulled without umount, so the dirty bit of the volume is set.
    const said = run('fsck.vfat', ['-n', part], [0, 1]);
    const known = /^$|^fsck|boot sector and its backup|mostly harmless|65:01\/00|Not automatically|[Dd]irty bit|Leaving filesystem|files, \d+\/\d+ clusters/;
    if (said.split('\n').some((l) => !known.test(l))) throw new Error(said);
    const list = run('mdir', ['-b', '-/', '-i', part, '::']);
    if (/square|gone/i.test(list)) throw new Error(`deleted files are there: ${list}`);
    for (const [, sum, path] of sums.matchAll(/^([0-9a-f]{32}) +(\S+)$/gm)) {
      run('mcopy', ['-n', '-o', '-i', part, `::${path}`, `${out}/file`]);
      if (md5(readFileSync(`${out}/file`)) !== sum) throw new Error(`${path} differs`);
    }
    if ([...sums.matchAll(/^[0-9a-f]{32} /gm)].length !== 3) throw new Error(sums);
    return `volume without damage, 3 files equal, ${(m.exported.get('data')!.length / 1e6).toFixed(0)} MB stored`;
  },

  async pull(m, out) {
    await m.plug(LARGE);
    await m.mount();
    const at = 6 * 2 ** 30;
    // One stream writes the volume through the cache, one the end of the disk with O_SYNC.
    await m.python(`${WRITE}
import subprocess
code='''${WRITE}
f=os.open('/dev/sda',os.O_RDWR|os.O_SYNC)
log=os.open('/tmp/acked',os.O_CREAT|os.O_TRUNC|os.O_WRONLY)
for n in range(1000000):
  try:
    if os.pwrite(f,block(n),${at}+n*4096)!=4096: break
  except OSError: break
  os.pwrite(log,b'%d'%n,0)
os.write(log,b'')
open('/tmp/ended','w')
'''
subprocess.Popen(['${PYTHON}','-c',code],close_fds=True)
subprocess.Popen('cat /dev/zero | tr "\\\\\\\\0" x > /tmp/m/long',shell=True,close_fds=True)`);
    const from = m.last?.clocks?.vtimeS ?? 0;
    await m.do(undefined, (r) => (r.clocks?.vtimeS ?? 0) > from + 5);
    if (Number(await m.shell('cat /tmp/acked; echo')) < 50) throw new Error('the guest does not write');
    await m.unplug();
    const last = Number(await m.shell('for i in 1 2 3 4 5 6; do [ -f /tmp/ended ] && break; sleep 1; done; [ -f /tmp/ended ] && cat /tmp/acked; echo'));
    if (!(last > 50)) throw new Error('the writer did not end');
    const stored = Stored.of(m, LARGE);
    for (let n = 0; n <= last; n++) {
      if (!Buffer.from(await stored.read(at + n * 4096, 4096)).equals(pattern(n))) throw new Error(`block ${n} of ${last} is missing`);
    }
    await stored.partition(`${out}/part.img`);
    const list = run('mdir', ['-i', `${out}/part.img`, '::']);
    if (!/square/i.test(list)) throw new Error(list);
    await m.plug(LARGE);
    await m.mount();
    await m.unplug();
    return `${last + 1} writes that ended are all there, the next stick works`;
  },

  async erase(m) {
    await m.plug(LARGE);
    const [first, length] = [2.5 * 2 ** 30, 3 * 2 ** 30];
    const places = [2 * 2 ** 30, first - 4096, first, 2 ** 32 - 4096, 2 ** 32, 5 * 2 ** 30, first + length - 4096, first + length];
    // WRITE SAME (16) of a zero block through SG_IO: Linux does not send it to a USB stick by itself.
    const said = await m.python(`${WRITE}
import fcntl,sys
# This Python has no ctypes. CPython keeps the content of bytes at the end of the object.
def at(b): return id(b)+sys.getsizeof(b'')-1
f=os.open('/dev/sda',os.O_RDWR|os.O_SYNC)
places=${JSON.stringify(places)}
for n,p in enumerate(places): os.pwrite(f,block(n+1),p)
cdb=struct.pack('>BBQIBB',0x93,0,${first / 512},${length / 512},0,0)
data=bytes(512)
sense=struct.pack('32B',*[0]*32)
h=bytearray(struct.pack('@iiBBHIPPPIIiPBBBBHHiII',83,-2,16,32,0,512,at(data),at(cdb),at(sense),60000,0,0,0,0,0,0,0,0,0,0,0,0))
fcntl.ioctl(f,0x2285,h)
print('SENSE',sense[:18].hex(),'STATUS',h[-20:].hex())
os.pwrite(f,block(99),5*2**30+8192)
os.system('echo 3 > /proc/sys/vm/drop_caches')
print('READ',[os.pread(f,4096,p)==(b'\\0'*4096 if ${first}<=p<${first + length} else block(n+1)) for n,p in enumerate(places)])`);
    if (!said.includes(`SENSE ${'00'.repeat(18)}`) || !said.includes(`READ [${places.map(() => 'True').join(', ')}]`)) throw new Error(said);
    await m.unplug();
    const stored = Stored.of(m, LARGE);
    for (const [i, p] of places.entries()) {
      const want = p >= first && p < first + length ? new Uint8Array(4096) : pattern(i + 1);
      if (!Buffer.from(await stored.read(p, 4096)).equals(want)) throw new Error(`the page has something else at ${p}`);
    }
    if (!Buffer.from(await stored.read(5 * 2 ** 30 + 8192, 4096)).equals(pattern(99))) throw new Error('the write after the erase is missing');
    return `3 GiB read as zeros on both sides, index of ${m.exported.get('index')!.length} bytes`;
  },

  async plain(m) {
    await m.plug(LARGE, false);
    await m.mount();
    const sums = await m.shell('head -c 5000000 /dev/urandom > /tmp/a; cp /tmp/a /tmp/m/a; sync; echo 3 > /proc/sys/vm/drop_caches; md5sum /tmp/a /tmp/m/a; rm /tmp/a');
    const [a, b] = [...sums.matchAll(/^[0-9a-f]{32}/gm)].map(String);
    if (!a || a !== b) throw new Error(sums);
    await m.unplug();
    if (m.exported.size) throw new Error('the page got writes');
    // The same image again: nothing of the first time is left.
    await m.plug(LARGE, false);
    await m.mount();
    if ((await m.shell('echo /tmp/m/*')).trim() !== '/tmp/m/square.gcode') throw new Error('the writes of the first time are there');
    await m.unplug();
    return 'the guest reads its own writes until the stick is out';
  },

  async many(m) {
    const plugs = Number(env.PLUGS ?? 24);
    const seen: number[] = [];
    for (let n = 1; n <= plugs; n++) {
      const bytes = n % 4 === 0 ? LARGE : (64 + n * 37) * MIB;
      await m.plug(bytes);
      await m.mount();
      const sum = (await m.shell(`head -c ${n * 100_000} /dev/urandom > /tmp/m/n${n}; sync; md5sum /tmp/m/n${n}`)).slice(0, 32);
      await m.unplug();
      const part = `${root}.scratch/stick-many/part.img`;
      await Stored.of(m, bytes).partition(part);
      run('mcopy', ['-n', '-o', '-i', part, `::n${n}`, `${part}.file`]);
      if (md5(readFileSync(`${part}.file`)) !== sum) throw new Error(`stick ${n}: the file differs`);
      seen.push(threads(m.browser));
      console.log(`  stick ${n}, ${(bytes / MIB).toFixed(0)} MiB: ${seen.at(-1)} threads, ${m.last?.clocks?.vtimeS.toFixed(0)} s virtual`);
    }
    // The browser's own pools move by a few.
    if ((seen.at(-1) ?? 0) > (seen[1] ?? 0) + 8) throw new Error(`threads: ${seen.join(' ')}`);
    return `${plugs} sticks, each seen and written`;
  },

  async save(m, out) {
    await m.plug(LARGE);
    await m.mount();
    await m.shell('head -c 9000000 /dev/urandom > /tmp/m/before; md5sum /tmp/m/before > /tmp/sum');
    // Not synced: the cache of the guest is part of the machine.
    await m.do({ do: 'save', stick: true }, (r) => { if (r.stored < 0) throw new Error(m.log); return r.stored > 0; });
    await m.do({ do: 'reload' }, (r) => r.resumed && r.phase === 'running');
    await m.do({ do: 'turbo', on: true }, () => true);
    const said = await m.shell('sync; echo 3 > /proc/sys/vm/drop_caches; md5sum -c /tmp/sum; md5sum /tmp/m/square.gcode; head -c 4000000 /dev/urandom > /tmp/m/after; sync; ' +
      'md5sum /tmp/m/before /tmp/m/after; dmesg | tail -40 | cut -c1-110');
    if (!said.includes('/tmp/m/before: OK') || !said.includes(fileMd5)) throw new Error(said);
    await m.unplug();
    const part = `${out}/part.img`;
    await Stored.of(m, LARGE).partition(part);
    for (const [, sum, name] of said.matchAll(/^([0-9a-f]{32}) +\/tmp\/m\/(before|after)$/gm)) {
      run('mcopy', ['-n', '-o', '-i', part, `::${name}`, `${out}/file`]);
      if (md5(readFileSync(`${out}/file`)) !== sum) throw new Error(`${name} differs`);
    }
    await m.plug(300 * MIB);
    await m.mount();
    await m.unplug();
    return 'read and written after the load, both files equal, the next stick works';
  },

  async trim(m) {
    const trim = async () => {
      // FITRIM of the data partition erases on the eMMC. Freed space, or there is nothing to trim the second time.
      const said = await m.python(`import os,fcntl,struct
open('/data/fill','wb').write(bytes(30000000)); os.system('sync; rm /data/fill; sync')
r=bytearray(struct.pack('<QQQ',0,2**63,0))
fcntl.ioctl(os.open('/data',os.O_RDONLY),0xC0185879,r)
print('TRIMMED',struct.unpack('<QQQ',r)[1])`);
      const bytes = Number(/TRIMMED (\d+)/.exec(said)?.[1]);
      if (!(bytes > 30e6)) throw new Error(said);
      return (bytes / 1e6).toFixed(0);
    };
    const loaded = await trim();
    await m.do({ do: 'save' }, (r) => { if (r.stored < 0) throw new Error(m.log); return r.stored > 0; });
    await m.do({ do: 'resume' }, (r) => r.phase === 'running');
    return `${loaded} MB trimmed after a load, ${await trim()} MB after a save`;
  },
};

let failed = false;
for (const name of wanted.length ? wanted : Object.keys(parts)) {
  const part = parts[name];
  if (!part) throw new Error(`no part ${name}`);
  const out = `${root}.scratch/stick-${name}`;
  mkdirSync(out, { recursive: true });
  const m = new Machine();
  const from = performance.now();
  let result = '';
  const work = m.do(undefined, (r) => r.phase === 'running' && r.clocks !== null)
    .then(() => m.do({ do: 'turbo', on: true }, () => true))
    // Kernel messages would mix with the answers.
    .then(() => m.shell('dmesg -n 1'))
    .then(() => part(m, out))
    .then((text) => { result = text; m.end(new Error('done')); },
      (e: unknown) => { failed = true; result = `FAIL ${String(e)}\n${m.output.slice(-4000)}\n${m.log.slice(-1500)}`; m.end(new Error('failed')); });
  if (!await runVm({
    build: env.BUILD ?? 'build/wasm', args: [], printer: { icount: env.ICOUNT ?? DEFAULT_ICOUNT },
    files: { '/eboard-boot.bin': `${root}build/iap/eboard_iap_64k.bin` }, disk, state,
    limitMs: Number(env.LIMIT ?? 240) * 1000,
    onBrowser: (pid) => { m.browser = pid; },
    onExport: (n, data) => { m.exported.set(n, data); },
    onReport: (r) => m.report(r),
  })) m.end(new Error('time limit'));
  await work;
  console.log(`${name}: ${result}, ${((performance.now() - from) / 1000).toFixed(0)} s wall, load ${loadavg()[0]?.toFixed(0)}`);
}
console.log(failed ? 'FAIL' : 'PASS');
process.exit(failed ? 1 : 0);
