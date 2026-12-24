// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, test } from 'bun:test';
import { startsForgeX, stickContent, type StickRules } from './stick-content';

const at = (...paths: string[]) => stickContent(paths, { forgeX: false, startedOnce: null, forgeXReads: true, forgeXRuns: false, forgeXStarts: false });

const END = ' At "Upgrade completed!" take the stick out: untick "Plugged in" in the tab "USB stick". Then press "Restart the printer" there. It writes the firmware of its controllers and restarts once more by itself.';

describe('what a stick does', () => {
  test('packages and scripts run at the start', () => {
    expect(at('Adventurer5MPro-5.1.9.tgz', 'a.gx')).toEqual({ atStart: true, update: true, text: `The printer installs Adventurer5MPro-5.1.9.tgz when it starts.${END}` });
    expect(at('Adventurer5MPro-5.2.0.tgz', 'Adventurer5MPro-5.1.9.tgz').text).toContain('installs Adventurer5MPro-5.2.0.tgz when it starts. It is the newest');
    expect(at('flashforge_init.sh', 'live/run').atStart).toBe(true);
    // The package comes first, as in auto_run.sh.
    expect(at('flashforge_init.sh', 'Adventurer5MPro-x.tgz').text).toContain('Adventurer5MPro-x.tgz');
  });
  test('a package with a space in its name is not installed', () => {
    const name = 'Adventurer5MPro-5.1.9 (1).tgz';
    expect(at(name)).toEqual({ atStart: false, update: false, text: `The printer cannot install ${name}: there is a space in its name. Rename it on the stick, for example to Adventurer5MPro-5.1.9.tgz.` });
    expect(at('Adventurer5MPro-my own.tgz').text).toContain('to Adventurer5MPro-my-own.tgz.');
    // auto_run.sh takes only the newest, then the script.
    expect(at(name, 'Adventurer5MPro-5.1.9.tgz').atStart).toBe(false);
    expect(at(name, 'flashforge_init.sh').text).toBe('The printer runs flashforge_init.sh when it starts.');
  });
  test('a stick that is out does nothing at the start', () => {
    const out = (name: string) => stickContent([name], { forgeX: true, startedOnce: true, forgeXReads: true, forgeXRuns: false, forgeXStarts: false, out: true }).text;
    expect(out('Adventurer5MPro-5.2.0.tgz')).toBe(`The printer installs Adventurer5MPro-5.2.0.tgz when it starts with the stick in.${END}`);
    expect(out('flashforge_init.sh')).toBe('The printer runs flashforge_init.sh when it starts with the stick in.');
  });
  test('Forge-X needs a base system that can take it', () => {
    const name = 'Adventurer5MPro-ForgeX-1.4.2.tgz';
    expect(at(name)).toEqual({ atStart: false, update: false, text: `${name}: this version of the base system cannot install Forge-X yet.` });
    const on = (startedOnce: boolean | null, forgeXStarts: boolean | null = false) => stickContent([name], { forgeX: true, startedOnce, forgeXReads: true, forgeXRuns: false, forgeXStarts }).text;
    const installs = `The printer installs ${name} when it starts.`;
    const after = ' At INSTALLATION COMPLETE take the stick out: untick "Plugged in" in the tab "USB stick". Then press REBOOT on the display.';
    expect(on(true)).toBe(`${installs}${after}`);
    expect(on(null)).toBe(`${installs} Before that, the printer must have started once without the stick.${after}`);
    // The native machine tells no steps, so all of them stand at once.
    expect(on(true, null)).toStartWith(`${installs}${after} Let the first start of Forge-X finish`);
    expect(on(null, true)).toBe(`${installs}${after}`);
    expect(on(false)).toContain('without the stick: pull it, restart, and wait for the home screen.');
    expect(stickContent([name], { forgeX: true, startedOnce: false, forgeXReads: true, forgeXRuns: false, forgeXStarts: false, out: true }).text).toContain('without the stick: wait for the home screen.');
  });
  test('the text has the next step of an install, and none that is over', () => {
    const forgeX = 'Adventurer5MPro-ForgeX-1.4.2.tgz';
    const official = 'Adventurer5MPro-5.2.0.tgz';
    const rules = { forgeX: true, startedOnce: true, forgeXReads: true, forgeXRuns: false, forgeXStarts: null };
    const on = (name: string, more: Partial<StickRules>) => stickContent([name, 'installer.log'], { ...rules, ...more }).text;
    const found = [forgeX, official];
    expect(on(forgeX, { found })).toBe(`The printer has found ${forgeX} and installs it, which takes some minutes. At INSTALLATION COMPLETE take the stick out: untick "Plugged in" in the tab "USB stick". Then press REBOOT on the display.`);
    expect(on(forgeX, { found, out: true })).toBe(`When the display says INSTALLATION COMPLETE, press REBOOT on it. Leave the stick out: with it in, the printer installs ${forgeX} again.`);
    expect(on(forgeX, { out: true, forgeXStarts: true, forgeXBegins: true })).toBe(`Forge-X starts. Let the first start of Forge-X finish, some minutes, before you restart the printer or close the page. If the official software appears instead, restart the printer once more. Leave the stick out: with it in, the next start installs ${forgeX} again.`);
    expect(on(forgeX, { out: true, forgeXStarts: true })).toBe(`Forge-X is on the printer. Leave the stick out: with it in, the next start installs ${forgeX} again.`);
    expect(on(official, { found, forgeXStarts: false })).toStartWith(`The printer has found ${official} and installs it, which takes some minutes. At "Upgrade completed!" take the stick out`);
    expect(on(official, { found, out: true, forgeXStarts: false })).toBe('When the display says "Upgrade completed!", press "Restart the printer" in the tab "USB stick". It writes the firmware of its controllers and restarts once more by itself.');
    // Put on the stick after the printer had looked: that comes at the next start.
    expect(on(forgeX, { found: [official] })).toStartWith(`The printer installs ${forgeX} when it starts.`);
    expect(on(forgeX, { found, forgeX: false })).toContain('cannot install Forge-X yet');
  });
  test.each([
    ['Adventurer5M-5.1.9.tgz', 'This is the Pro'],
    ['Adventurer5MPro-5.1.9.tgz.zip', 'packed once more'],
    ['Adventurer5MPro-5.1.9.zip', 'packed once more'],
    ['adventurer5mpro-5.1.9.tgz', 'starts with Adventurer5MPro-'],
    ['Adventurer5MPro-5.1.9.TGZ', 'ends with .tgz'],
    ['reforge-1.0.tar.gz', 'does not take reforge-1.0.tar.gz'],
    ['software-5.1.9.tar.xz', 'without its flashforge_init.sh'],
    ['x/flashforge_init.sh', 'lies in a folder'],
    ['x/y/Adventurer5MPro-1.tgz', 'lies in a folder'],
    ['cube.gx', 'Start the print on the display'],
    ['notes.txt', 'Nothing on it starts by itself'],
  ])('%s does not', (name, why) => {
    const s = at(name);
    expect(s.atStart).toBe(false);
    expect(s.text).toContain(why);
  });
});

test('of several packages Forge-X takes the first by name', () => {
  const rules = { forgeX: true, startedOnce: true, forgeXReads: true, forgeXRuns: true, forgeXStarts: true };
  const two = ['Adventurer5MPro-5.2.0.tgz', 'Adventurer5MPro-5.1.9.tgz'];
  expect(stickContent(two, rules).text).toStartWith('The printer installs Adventurer5MPro-5.1.9.tgz when it starts. Of several packages Forge-X takes the first by name: delete those');
  expect(stickContent(two.slice(0, 1), rules).text).toStartWith('The printer installs Adventurer5MPro-5.2.0.tgz when it starts. At "Upgrade completed!"');
});

test('a display of Forge-X that cannot read the stick is named', () => {
  const rules = { forgeX: true, startedOnce: true, forgeXReads: false, forgeXRuns: true, forgeXStarts: true };
  expect(stickContent(['a.gcode'], rules).text).toContain('Forge-X cannot read the stick');
  expect(stickContent(['a.gcode'], { ...rules, forgeXReads: true }).text).toBe('Start the print on the display.');
  expect(stickContent(['a.gcode'], { ...rules, forgeXRuns: false, forgeXStarts: false }).text).toBe('Start the print on the display.');
  expect(stickContent(['a.gcode'], { ...rules, forgeXRuns: false, forgeXStarts: false, off: true }).text).toBe('Start the real firmware, then the print on its display.');
  expect(stickContent(['a.gcode'], { ...rules, forgeXRuns: false, forgeXStarts: false, out: true }).text).toBe('Put the stick in, then start the print on the display.');
  expect(stickContent(['a.gcode'], { ...rules, forgeXRuns: false, forgeXStarts: false, out: true, off: true }).text).toStartWith('Put the stick in, start the real firmware');
  const pack = ['Adventurer5MPro-ForgeX-1.4.2.tgz'];
  expect(stickContent(pack, rules).text).toContain('cannot read a USB stick yet');
  expect(stickContent(pack, { ...rules, forgeXReads: true }).text).not.toContain('cannot read');
});

describe('Forge-X looks at the stick by rules of its own', () => {
  const rules = { forgeX: true, startedOnce: true, forgeXReads: true, forgeXRuns: true, forgeXStarts: true };
  const text = (...paths: string[]) => stickContent(paths, rules).text;
  test('it installs a package with a space in its name, and a .tar.xz before any .tgz', () => {
    expect(stickContent(['Adventurer5MPro-5.1.9 (1).tgz'], rules)).toMatchObject({ atStart: true, update: true });
    expect(text('Adventurer5MPro-5.1.9 (1).tgz')).toStartWith('The printer installs Adventurer5MPro-5.1.9 (1).tgz when it starts. At "Upgrade completed!"');
    expect(text('Adventurer5MPro-5.1.9.tgz', 'Adventurer5MPro-z.tar.xz')).toStartWith('The printer installs Adventurer5MPro-z.tar.xz when');
  });
  test('files that take it off the printer', () => {
    expect(stickContent(['REMOVE_MOD'], rules)).toEqual({ atStart: true, update: false, text: 'Forge-X finds REMOVE_MOD when it starts and removes itself with its settings.' });
    expect(text('REMOVE_MOD_SOFT.txt')).toContain('leaves its settings');
    expect(text('REMOVE_MOD', 'SKIP_MOD')).toContain('finds SKIP_MOD when');
    // A package and the script come before them.
    expect(text('REMOVE_MOD', 'Adventurer5MPro-5.1.9.tgz')).toContain('installs');
    expect(text('REMOVE_MOD', 'flashforge_init.sh')).toBe('The printer runs flashforge_init.sh when it starts.');
    for (const name of ['REMOVE_MODS', 'x/REMOVE_MOD']) expect(text(name)).toBe('Nothing on it starts by itself.');
    expect(stickContent(['REMOVE_MOD'], { ...rules, forgeXRuns: false, forgeXStarts: false }).text).toBe('Nothing on it starts by itself.');
  });
  test('both are told where it is not known who starts next', () => {
    const before = { ...rules, forgeXRuns: false, forgeXStarts: null };
    const two = stickContent(['Adventurer5MPro-5.2.0.tgz', 'Adventurer5MPro-5.1.9.tgz'], before).text;
    expect(two).toStartWith('The printer installs Adventurer5MPro-5.2.0.tgz when it starts. It is the newest');
    expect(two).toContain('If Forge-X is on the printer: The printer installs Adventurer5MPro-5.1.9.tgz');
    const [official, forgeX] = two.split(' If Forge-X is on the printer: ');
    expect(official).toEndWith('It writes the firmware of its controllers and restarts once more by itself.');
    expect(forgeX).toEndWith('Forge-X stays on it and has written the firmware of the controllers by then.');
    expect(stickContent(['Adventurer5MPro-5.2.0.tgz'], before).text).not.toContain('If Forge-X');
    expect(startsForgeX(undefined, false)).toBeNull();
    expect(startsForgeX(null, true)).toBeNull();
    expect(startsForgeX('1.4.2', false)).toBe(true);
    expect(startsForgeX('1.4.2', true)).toBe(true);
    expect(startsForgeX(null, false)).toBe(false);
  });
  test('it writes the controllers right after an official update, the official firmware at the next start', () => {
    const end = (forgeXStarts: boolean | null) => stickContent(['Adventurer5MPro-5.1.9.tgz'], { ...rules, forgeXRuns: false, forgeXStarts }).text.split('"Restart the printer" there. ')[1];
    expect(end(true)).toBe('Forge-X stays on it and has written the firmware of the controllers by then.');
    expect(end(false)).toBe('It writes the firmware of its controllers and restarts once more by itself.');
    expect(end(null)).toBe('It may write the firmware of its controllers and restart once more by itself.');
  });
  test('only files that the display lists are to print', () => {
    expect(text('a.gx')).toBe('Nothing on it starts by itself.');
    expect(text('a.gco')).toBe('Start the print on the display.');
  });
});
