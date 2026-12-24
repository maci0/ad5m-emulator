// What the printer does with a USB stick, from the names on it. The rules are
// those of /opt/auto_run.sh in the official firmware: only while the system
// starts, only in the root of the stick, the newest Adventurer5MPro-*.tgz
// first, else flashforge_init.sh. Forge-X 1.4.2 looks before that script, by
// rules of its own: .shell/boot/init_boot_flag.sh and install-image.sh.
// SPDX-License-Identifier: GPL-2.0-or-later

import { CANNOT, lists } from './gcode-file';

export interface StickContent {
  /** The printer installs or runs something at its next start. */
  atStart: boolean;
  /** It is a package, which is finished only by a restart after the install. */
  update: boolean;
  /** For the visitor: what will happen, or why nothing will. */
  text: string;
}

const PACKAGE = /^Adventurer5MPro-.*\.tgz$/;
/** The printer installs a file of this name from the stick. */
export const isPackage = (name: string): boolean => PACKAGE.test(name);
export const isForgeX = (name: string): boolean => /forge-?x/i.test(name);
const SCRIPT = 'flashforge_init.sh';
/** find_firmware_image() of Forge-X takes these, the .tar.xz first, each kind by name, also with a space in it. */
const FORGE_X_PACKAGE = [/^Adventurer5MPro-.*\.tar\.xz$/, PACKAGE];
/** Files by which Forge-X takes itself off or steps aside, in the order in which it looks (FLAGS in init_boot_flag.sh). */
const FLAGS: readonly (readonly [RegExp, string])[] = [
  [/^SKIP_MOD(\.[^/]*)?$/, 'starts the official software instead of itself'],
  [/^SKIP_MOD_SOFT(\.[^/]*)?$/, 'starts the official software instead of itself'],
  [/^REMOVE_MOD(\.[^/]*)?$/, 'removes itself with its settings'],
  [/^REMOVE_MOD_SOFT(\.[^/]*)?$/, 'removes itself and leaves its settings'],
];
/** Parts of an unpacked update package. */
const PART = /^((control|kernel|library|software)-.*\.tar\.xz|forge-x-init)$/;

export interface StickRules {
  /** Whether the base system of this machine has what Forge-X needs. */
  forgeX: boolean;
  /** Whether the stock software of this disk has run once. Null: not known. */
  startedOnce: boolean | null;
  /** Whether the display of Forge-X can read a stick on this base system. */
  forgeXReads: boolean;
  /** Forge-X shows its display now. */
  forgeXRuns: boolean;
  /** Whose rules hold for the stick at the next start: whether Forge-X is on the disk. Null: not known. */
  forgeXStarts: boolean | null;
  /** No printer runs or starts, so its display does nothing. */
  off?: boolean;
  /** The visitor has the stick out of the port. */
  out?: boolean;
}

/** StickRules.forgeXStarts. `forgeX`: as in shownBy(), from before this start. `installs`: this start has installed a package, perhaps Forge-X. Where Forge-X was, it stays with either package. */
export const startsForgeX = (forgeX: string | null | undefined, installs: boolean): boolean | null =>
  forgeX === undefined || (installs && forgeX === null) ? null : forgeX !== null;

/** `paths` as on the stick, newest file first where the order matters. */
export function stickContent(paths: readonly string[], rules: StickRules): StickContent {
  const own = officialContent(paths, rules);
  if (rules.forgeXStarts === false) return own;
  const its = forgeXContent(paths, rules);
  if (rules.forgeXStarts) return its ?? own;
  // Not known: both, where they differ.
  if (its === null || its.text === own.text) return own;
  const text = (forgeXStarts: boolean): string => stickContent(paths, { ...rules, forgeXStarts }).text;
  return { atStart: own.atStart || its.atStart, update: own.update || its.update, text: `${text(false)} If Forge-X is on the printer: ${text(true)}` };
}

/** What Forge-X does with the stick before the official start script sees it; null: nothing. */
function forgeXContent(paths: readonly string[], rules: StickRules): StickContent | null {
  const root = paths.filter((p) => !p.includes('/'));
  const packs = FORGE_X_PACKAGE.flatMap((kind) => root.filter((n) => kind.test(n)).sort());
  if (packs.length > 0) return install(packs[0]!, packs.length < 2 ? '' : ' Of several packages Forge-X takes the first by name: delete those that you do not want.', rules);
  if (root.includes(SCRIPT)) return null;
  for (const [flag, what] of FLAGS) {
    const name = root.find((n) => flag.test(n));
    if (name) return { atStart: true, update: false, text: `Forge-X finds ${name} ${whenText(rules)} and ${what}.` };
  }
  return null;
}

const whenText = ({ out }: StickRules): string => (out ? 'when it starts with the stick in' : 'when it starts');

function officialContent(paths: readonly string[], rules: StickRules): StickContent {
  const root = paths.filter((p) => !p.includes('/'));
  const packs = root.filter((n) => PACKAGE.test(n));
  const pack = packs[0];
  // The script has the name without quotes, so it takes one with a space for several, and goes on.
  const spaced = pack?.includes(' ') && !root.includes(SCRIPT);
  if (pack && spaced) return no(`The printer cannot install ${pack}: there is a space in its name. Rename it on the stick, for example to ${withoutSpace(pack)}.`);
  if (pack && !pack.includes(' ')) {
    return install(pack, packs.length < 2 ? '' : ' It is the newest package on the stick; the others are not used.', rules);
  }
  if (root.includes(SCRIPT)) return { atStart: true, update: false, text: `The printer runs ${SCRIPT} ${whenText(rules)}.` };
  const wrong = root.map(whyNot).find((t) => t !== null);
  if (wrong) return no(wrong);
  if (root.some((n) => PART.test(n))) {
    return no(`This is an unpacked update without its ${SCRIPT}, so the printer does not install it. Use the package as it is, Adventurer5MPro-*.tgz.`);
  }
  const inside = paths.find((p) => p.includes('/') && (PACKAGE.test(base(p)) || base(p) === SCRIPT));
  if (inside) return no(`${inside} lies in a folder. The printer only looks at the top of the stick. Put it there without the folder.`);
  if (rules.forgeXRuns && !rules.forgeXReads && root.some((n) => lists(n, 'forge-x') || lists(n, 'official'))) return no(CANNOT);
  if (root.some((n) => lists(n, rules.forgeXRuns ? 'forge-x' : 'official'))) return no(printText(rules));
  return no('Nothing on it starts by itself.');
}

function install(pack: string, more: string, rules: StickRules): StickContent {
  if (isForgeX(pack) && !rules.forgeX) return no(`${pack}: this version of the base system cannot install Forge-X yet.`);
  // Forge-X changes the printer.cfg that the stock software writes at its first start.
  const first = isForgeX(pack) && rules.startedOnce !== true
    ? ` Before that, the printer must have started once without the stick${rules.startedOnce === null ? '' : `: ${rules.out ? '' : 'pull it, restart, and '}wait for the home screen`}.` : '';
  // Forge-X's boot guard starts the stock software once after a start that was cut short.
  const after = isForgeX(pack) ? ' At INSTALLATION COMPLETE take the stick out here, then press REBOOT on the display. Let the first start of Forge-X finish, some minutes, before you restart the printer or close the page. If the stock software appears instead, restart the printer once more.'
    : ` At "Upgrade completed!" take the stick out here, then restart the printer. ${controllersText(rules)}`;
  const later = isForgeX(pack) && !rules.forgeXReads ? ' Its display cannot read a USB stick yet: for prints from the stick stay with the official firmware.' : '';
  return { atStart: true, update: true, text: `The printer installs ${pack} ${whenText(rules)}.${more}${first}${after}${later}` };
}

/** The official update leaves its controllers to the next start. Forge-X writes them right after it (update_stock_mcu() in install-image-runner.sh). */
const controllersText = ({ forgeXStarts }: StickRules): string => (forgeXStarts ? 'Forge-X stays on it and has written the firmware of the controllers by then.'
  : `It ${forgeXStarts === false ? 'writes' : 'may write'} the firmware of its controllers and ${forgeXStarts === false ? 'restarts' : 'restart'} once more by itself.`);

function printText({ out, off }: StickRules): string {
  if (out) return off ? 'Put the stick in, start the real firmware, then the print on its display.' : 'Put the stick in, then start the print on the display.';
  return off ? 'Start the real firmware, then the print on its display.' : 'Start the print on the display.';
}

const no = (text: string): StickContent => ({ atStart: false, update: false, text });
/** "x (1).tgz" is the second download of x.tgz. */
const withoutSpace = (name: string): string => name.replace(/ \(\d+\)(?=\.tgz$)/, '').replaceAll(' ', '-');
const base = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** For a file that looks like an update but is not taken as one. */
function whyNot(name: string): string | null {
  if (/\.(tgz|tar\.gz)\.(zip|gz|7z)$/i.test(name) || /^adventurer5m.*\.zip$/i.test(name)) {
    return `${name} is packed once more. Unpack it, then use the .tgz file in it.`;
  }
  if (!/\.(tgz|tar\.gz)$/i.test(name)) return null;
  if (/^adventurer5m-/i.test(name)) return `${name} is for the Adventurer 5M. This is the Pro: it only takes packages named Adventurer5MPro-*.tgz.`;
  return `The printer does not take ${name}: the name of a package starts with Adventurer5MPro- and ends with .tgz.`;
}
