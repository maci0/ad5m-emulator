#!/usr/bin/env bun
// Writes manifest.tsv and components.json: where every file comes from.
//
// manifest.tsv has the columns of tools/image/README.md: path, component,
// version, licence, source. components.json has the rest of the evidence: archive
// hashes, bundled code, licence texts, patches.
//
// Run it after a change of versions or packages, then read the difference. The
// build does not run it: compose.ts only checks the tree against the result.
// SPDX-License-Identifier: GPL-2.0-or-later

import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { options, run } from '../image/args.ts';
import { byText } from '../image/fsmap.ts';
import { type Component, Rules } from './rules.ts';

const USAGE = `make-manifest.ts --work WORKDIR --paths LIST
    LIST is the output of \`compose.ts --list-only\``;
const HERE = import.meta.dir;
const OWN_URL = 'https://github.com/maci0/ad5m-emulator';
const PY = 'opt/Python-3.7.11';
const SITE = `${PY}/lib/python3.7/site-packages`;

/** First match wins, so narrow globs come first. */
const GLOBS: readonly (readonly [glob: string, component: string])[] = [
  ['dev/console', 'ad5m-emulator'],
  ['dev/null', 'ad5m-emulator'],
  ['init', 'ad5m-emulator'],
  ['etc/fstab', 'ad5m-emulator'],
  ['etc/adb_conf.sh', 'ad5m-emulator'],
  ['etc/rtl_hostapd_2G.conf', 'ad5m-emulator'],
  ['opt/config/Adventurer5M.json', 'ad5m-emulator'],
  ['etc/init.d/S00seed', 'ad5m-emulator'],
  ['etc/init.d/S05devdirs', 'ad5m-emulator'],
  ['etc/fw_env.config', 'ad5m-emulator'],
  ['opt/uboot/fw_env.config', 'ad5m-emulator'],
  ['opt/klipper/start.sh', 'ad5m-emulator'],
  ['opt/klipper/usb_map.sh', 'ad5m-emulator'],
  ['opt/tslib-1.12/etc/*', 'ad5m-emulator'],
  ['opt/mjpg-streamer/www/*', 'ad5m-emulator'],
  ['opt/klipper/*', 'klipper'],
  ['opt/qt-4.8.6/lib/fonts/*', 'wqy-microhei'],
  ['opt/qt-4.8.6/*', 'qt'],
  ['opt/tslib-1.12/*', 'tslib'],
  ['opt/openssl-1.0.2d/*', 'openssl-1.0.2d'],
  ['opt/cloud/curl-7.55.1-https/*', 'curl'],
  ['opt/cloud/boost/*', 'boost'],
  ['opt/cloud/socketio/*', 'socketio'],
  ['opt/x264/*', 'x264'],
  ['opt/ffmpeg-4.0.2/*', 'ffmpeg'],
  ['opt/mjpg-streamer/*', 'mjpg-streamer'],
  ['opt/libffi-3.4.4/*', 'libffi'],
  [`${SITE}/numpy*/*`, 'numpy'],
  [`${SITE}/greenlet*/*`, 'greenlet'],
  [`${SITE}/jinja2/*`, 'jinja2'],
  [`${SITE}/Jinja2*/*`, 'jinja2'],
  [`${SITE}/markupsafe/*`, 'markupsafe'],
  [`${SITE}/MarkupSafe*/*`, 'markupsafe'],
  [`${SITE}/serial/*`, 'pyserial'],
  [`${SITE}/pyserial*/*`, 'pyserial'],
  [`${SITE}/pycparser*/*`, 'pycparser'],
  [`${SITE}/cffi*/*`, 'cffi'],
  [`${SITE}/*cffi*`, 'cffi'],
  [`${PY}/*`, 'python'],
  ['usr/lib/libpython3.7m.so.1.0', 'python'],
  ['usr/bin/python', 'python'],
  ['usr/bin/python3', 'python'],
  ['bin/bash', 'bash'],
  ['lib/ld-*', 'glibc'],
  ['lib/*-2.25.so', 'glibc'],
  ['usr/lib/libssl.so.1.1', 'openssl-1.1.1w'],
  ['usr/lib/libcrypto.so.1.1', 'openssl-1.1.1w'],
  ['lib/libgcc_s.so.1', 'gcc-runtime'],
  ['usr/lib/libatomic.so.1', 'gcc-runtime'],
  ['usr/lib/libstdc++.so.6*', 'gcc-runtime'],
];
/** Code of other projects inside a component's own files. */
const CONTAINS: Readonly<Record<string, readonly string[]>> = {
  qt: ['FreeType (FTL)', 'libjpeg (IJG)', 'libpng (Libpng)', 'zlib (Zlib)', 'HarfBuzz (MIT)', 'SHA-1 and MD5 (public domain)'],
  python: ['zlib 1.3.1 (Zlib)', 'Expat (MIT)', 'libmpdec (BSD-2-Clause)'],
  socketio: ['websocketpp (BSD-3-Clause)', 'rapidjson (MIT)', 'Boost.Asio (BSL-1.0)'],
  numpy: ['lapack_lite (BSD-3-Clause)', 'Random123, PCG64, SFC64, MT19937 (MIT, BSD-3-Clause)', 'PocketFFT (BSD-3-Clause)'],
};
const BUILT_FROM: Readonly<Record<string, readonly string[]>> = {
  python: ['zlib'],
  socketio: ['websocketpp', 'rapidjson', 'boost'],
};
/** Texts to install below /usr/share/licenses. The pattern is searched in the
 *  archive, below its top directory. */
const TEXTS: Readonly<Record<string, string>> = {
  qt: '(LICENSE\\.LGPL|LGPL_EXCEPTION\\.txt|src/3rdparty/(freetype/docs/FTL\\.TXT|libjpeg/README|libpng/LICENSE|harfbuzz/COPYING))',
  'openssl-1.0.2d': 'LICENSE',
  'openssl-1.1.1w': 'LICENSE',
  boost: 'LICENSE_1_0\\.txt',
  ffmpeg: '(LICENSE\\.md|COPYING\\.GPLv2)',
  'mjpg-streamer': 'mjpg-streamer-experimental/LICENSE',
  python: '(LICENSE|Modules/expat/COPYING)',
  zlib: 'LICENSE',
  'wqy-microhei': '(LICENSE_Apache2|LICENSE_GPLv3|AUTHORS|README)(\\.txt)?',
  numpy: '(LICENSE\\.txt|numpy/linalg/lapack_lite/LICENSE\\.txt|numpy/random/LICENSE\\.md|numpy/random/src/[a-z0-9]+/LICENSE\\.md)',
  'gcc-runtime': 'COPYING(3|\\.RUNTIME)',
  glibc: '(COPYING|COPYING\\.LIB|LICENSES)',
  greenlet: 'LICENSE(\\.PSF)?',
};
const DEFAULT_TEXT = '(COPYING|LICENSE|license)(\\.txt|\\.rst)?';
/** Buildroot names its licences with SPDX identifiers and free text. */
const SPDX_FIX: Readonly<Record<string, string>> = {
  'Public domain': 'LicenseRef-public-domain',
  'MIT-like with advertising clause': 'LicenseRef-MIT-advertising',
  'GPL-2.0': 'GPL-2.0-only',
  'GPL-2.0+': 'GPL-2.0-or-later',
  'LGPL-2.1+': 'LGPL-2.1-or-later',
};
/** Changes to upstream code, all in public places. */
const PATCHES = [
  { applies_to: 'socketio', path: 'tools/rootfs/stage-opt.sh', change: 'namespace sio renamed to ssio and emit to io_emit', url: OWN_URL },
  { applies_to: 'qt', path: 'tools/rootfs/patches/qt/0001-premultiplied-screen.patch', change: 'a screen with 8 alpha bits has a premultiplied format', url: OWN_URL },
  { applies_to: 'klipper', path: 'tools/rootfs/patches/klipper/0001-move-like-the-factory.patch', change: 'lookahead time 0.5 s, no driver checks when a motor is enabled', url: OWN_URL },
  { applies_to: 'busybox', path: 'tools/rootfs/patches/busybox/0001-touch-carry-seconds-over.patch', change: 'touch -d accepts more than 60 seconds and carries them over', url: OWN_URL },
  { applies_to: 'gcc-runtime: libstdc++.so.6.0.20', path: 'tools/rootfs/compose.ts', change: 'build directory in one assert message replaced by slashes', url: OWN_URL },
  { applies_to: 'Buildroot packages', path: 'package/*/*.patch', url: 'https://gitlab.com/buildroot.org/buildroot/-/tree/cd8011d7c9965e1bcfc9c18d4272943f9c333b68' },
];
/** Buildroot gives the licence of the package. fw_printenv also has
 *  lib/linux_string.c, from Linux without "or later", and lib/crc32.c of zlib. */
const SPDX_FILES: Readonly<Record<string, string>> = { 'uboot-tools': 'GPL-2.0-only AND Zlib' };
const BUSYBOX: ReadonlySet<string> = new Set(['bin/busybox', 'usr/share/udhcpc/default.script']);
const FROM_SKELETON = /^(skeleton|initscripts|ifupdown-scripts|urandom-scripts)/;
const SKELETON_FILES = /^(dev\/|etc\/|var\/|lib32|usr\/lib32|linuxrc|usr\/lib\/os-release)/;

/** Rows of a CSV with quoted cells, by the names in its first row. */
export function parseCsv(text: string): Map<string, string>[] {
  const rows: string[][] = [[]];
  for (const [, quoted, plain, end] of text.matchAll(/(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/g)) {
    rows.at(-1)!.push(quoted?.replaceAll('""', '"') ?? plain ?? '');
    if (end !== ',') rows.push([]);
  }
  const [head, ...body] = rows.filter((r) => r.length > 1);
  if (!head || body.some((r) => r.length !== head.length)) throw new Error('csv: rows of different lengths');
  return body.map((r) => new Map(r.map((cell, i) => [head[i]!, cell])));
}

/** The package table that `make legal-info` writes. */
function buildrootComponents(work: string): Map<string, Component> {
  const info = join(work, 'br-out/legal-info');
  const sums = new Map(readFileSync(join(info, 'legal-info.sha256'), 'utf8').trimEnd().split('\n').map((line): [string, string] => {
    const [, digest, name] = /^(\S+)\s+(.+?)\s*$/.exec(line) ?? [];
    if (!digest || !name) throw new Error(`legal-info.sha256: ${line}`);
    return [name, digest];
  }));
  const found = new Map<string, Component>();
  for (const row of parseCsv(readFileSync(join(info, 'manifest.csv'), 'utf8'))) {
    const cell = (column: string): string => {
      const value = row.get(column);
      if (value === undefined) throw new Error(`manifest.csv: no column ${column}`);
      return value;
    };
    const [name, version, archive] = [cell('PACKAGE'), cell('VERSION'), cell('SOURCE ARCHIVE')];
    if (archive === '' || archive === 'not saved') continue;
    const folder = `${name}-${version}`;
    const spdx = cell('LICENSE').replace(/\([^)]*\)/g, '').split(',').map((p) => SPDX_FIX[p.trim()] ?? p.trim()).join(' AND ');
    const saved = join(info, 'sources', folder);
    // Ours are listed in PATCHES.
    const patches = existsSync(saved) ? readdirSync(saved).filter((p) => p.endsWith('.patch') && !existsSync(join(HERE, 'patches', name, p))).sort(byText) : [];
    found.set(name, {
      version,
      spdx: SPDX_FILES[name] ?? spdx,
      source: { url: `${cell('SOURCE SITE').replace(/\/+$/, '')}/${archive}`, sha256: sums.get(`sources/${folder}/${archive}`) ?? '' },
      licence_dir: folder,
      ...(patches.length && { buildroot_patches: patches }),
    });
  }
  return found;
}

/** The components that are ours or pinned in sources.tsv. */
function pinned(): Map<string, Component> {
  const components = new Map<string, Component>([['ad5m-emulator', { version: 'in-tree', spdx: 'GPL-2.0-or-later', source: { url: OWN_URL, path: 'tools/rootfs/overlay' } }]]);
  for (const line of readFileSync(join(HERE, 'sources.tsv'), 'utf8').split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const [name, version, spdx, file, sha256, url] = line.split('\t');
    if (!name || !version || !spdx || !file || !sha256 || !url) throw new Error(`sources.tsv: ${line}`);
    if (name.startsWith('linaro-gcc') || name === 'cython') continue; // build tools
    components.set(name, {
      version,
      spdx,
      source: { url, sha256, file },
      licence_texts: TEXTS[name] ?? DEFAULT_TEXT,
      ...(CONTAINS[name] && { contains: CONTAINS[name] }),
      ...(BUILT_FROM[name] && { built_from: BUILT_FROM[name] }),
    });
  }
  components.set('buildroot', {
    version: '2026.08.2',
    spdx: 'GPL-2.0-or-later',
    source: {
      url: 'https://gitlab.com/buildroot.org/buildroot/-/archive/2026.08.2/buildroot-2026.08.2.tar.gz',
      sha256: '9e92f7761a01c59cec6753b243af52a8003b6ed1302a678dc4810d9255366c57',
      commit: 'cd8011d7c9965e1bcfc9c18d4272943f9c333b68',
    },
    licence_dir: 'buildroot',
  });
  return components;
}

/** The package that a path of the tree comes from, by the list of Buildroot. */
function packageOf(path: string, listed: string | undefined, tree: string): string | undefined {
  // Compiled from eudev's hwdb.d.
  if (path === 'lib/udev/hwdb.bin') return 'eudev';
  // package/busybox/inittab of Buildroot.
  if (path === 'etc/inittab') return 'buildroot';
  if (listed === undefined) {
    // Buildroot's list forgets files that a package installs again.
    const link = join(tree, path);
    if (BUSYBOX.has(path) || (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && basename(readlinkSync(link)) === 'busybox')) return 'busybox';
    return SKELETON_FILES.test(path) ? 'buildroot' : undefined;
  }
  return listed.startsWith('toolchain') ? 'glibc' : FROM_SKELETON.test(listed) ? 'buildroot' : listed;
}

function main(args: string[]): number {
  const a = options(args, { work: { type: 'string' }, paths: { type: 'string' } }, ['work', 'paths']);
  const work = a.work!;
  const components = pinned();
  const system = buildrootComponents(work);
  const owner = new Map(readFileSync(join(work, 'br-out/build/packages-file-list.txt'), 'utf8').trimEnd().split('\n').map((line): [string, string] => {
    const at = line.indexOf(',');
    return [line.slice(at + 1).replace(/^\.\//, ''), line.slice(0, at)];
  }));
  const rules: [path: string, component: string][] = GLOBS.map(([g, c]) => [g, c]);
  const globs = new Rules(GLOBS);
  const used = new Set([...GLOBS.map(([, c]) => c), 'zlib', 'websocketpp', 'rapidjson']);
  const unknown: string[] = [];
  let zoneinfo = false;
  for (const path of readFileSync(a.paths!, 'utf8').trimEnd().split('\n')) {
    if (path.startsWith('usr/share/licenses/') || globs.find(path) !== undefined) continue;
    if (path.startsWith('usr/share/zoneinfo/')) {
      zoneinfo = true;
      continue;
    }
    // The tree that --list-only leaves.
    const name = packageOf(path, owner.get(path), join(work, 'rootfs/tree'));
    const entry = name === undefined ? undefined : system.get(name);
    if (name !== undefined && entry) components.set(name, entry);
    if (name === undefined || !components.has(name)) {
      unknown.push(`${path} (${name ?? 'no package'})`);
      continue;
    }
    used.add(name);
    rules.push([path, name]);
  }
  if (zoneinfo) {
    const name = system.has('tzdata') ? 'tzdata' : 'zoneinfo';
    const entry = system.get(name);
    if (!entry) throw new Error('no package for usr/share/zoneinfo');
    components.set(name, entry);
    used.add(name);
    rules.push(['usr/share/zoneinfo/*', name]);
  }
  if (unknown.length) throw new Error(`no component for:\n  ${unknown.join('\n  ')}`);
  for (const name of [...used].sort(byText)) rules.push([`usr/share/licenses/${name}/*`, name]);
  const kept = [...components].filter(([name]) => used.has(name)).sort(([x], [y]) => byText(x, y));
  writeFileSync(join(HERE, 'components.json'), `${JSON.stringify({ components: Object.fromEntries(kept), patches: PATCHES }, null, 1)}\n`);
  const rows = rules.map(([path, name]) => {
    const entry = components.get(name);
    if (!entry) throw new Error(`no component ${name} for ${path}`);
    return [path, name, entry.version, entry.spdx, entry.source.url];
  });
  writeFileSync(join(HERE, 'manifest.tsv'), [['path', 'component', 'version', 'licence', 'source'], ...rows].map((r) => `${r.join('\t')}\n`).join(''));
  console.log(`${kept.length} components, ${rules.length} rules`);
  return 0;
}

if (import.meta.main) await run(USAGE, main);
