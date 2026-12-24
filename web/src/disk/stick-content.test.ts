// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, test } from 'bun:test';
import { stickContent } from './stick-content';

const at = (...paths: string[]) => stickContent(paths, { forgeX: false, startedOnce: null, forgeXReads: true, forgeXRuns: false });

const END = ' At "Upgrade completed!" take the stick out here, then restart the printer. It writes the firmware of its controllers and restarts once more by itself.';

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
    const out = (name: string) => stickContent([name], { forgeX: true, startedOnce: true, forgeXReads: true, forgeXRuns: false, out: true }).text;
    expect(out('Adventurer5MPro-5.2.0.tgz')).toBe(`The printer installs Adventurer5MPro-5.2.0.tgz when it starts with the stick in.${END}`);
    expect(out('flashforge_init.sh')).toBe('The printer runs flashforge_init.sh when it starts with the stick in.');
  });
  test('Forge-X needs a base system that can take it', () => {
    const name = 'Adventurer5MPro-ForgeX-1.4.2.tgz';
    expect(at(name)).toEqual({ atStart: false, update: false, text: `${name}: this version of the base system cannot install Forge-X yet.` });
    const on = (startedOnce: boolean | null) => stickContent([name], { forgeX: true, startedOnce, forgeXReads: true, forgeXRuns: false }).text;
    const installs = `The printer installs ${name} when it starts.`;
    const after = ' At INSTALLATION COMPLETE take the stick out here, then press REBOOT on the display. Let the first start of Forge-X finish, some minutes, before you restart the printer or close the page. If the stock software appears instead, restart the printer once more.';
    expect(on(true)).toBe(`${installs}${after}`);
    expect(on(null)).toBe(`${installs} Before that, the printer must have started once without the stick.${after}`);
    expect(on(false)).toContain('without the stick: pull it, restart, and wait for the home screen.');
    expect(stickContent([name], { forgeX: true, startedOnce: false, forgeXReads: true, forgeXRuns: false, out: true }).text).toContain('without the stick: wait for the home screen.');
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
  const rules = { forgeX: true, startedOnce: true, forgeXReads: true, forgeXRuns: true };
  const two = ['Adventurer5MPro-5.2.0.tgz', 'Adventurer5MPro-5.1.9.tgz'];
  expect(stickContent(two, rules).text).toStartWith('The printer installs Adventurer5MPro-5.1.9.tgz when it starts. Of several packages Forge-X takes the first by name: delete those');
  expect(stickContent(two.slice(0, 1), rules).text).toStartWith('The printer installs Adventurer5MPro-5.2.0.tgz when it starts. At "Upgrade completed!"');
});

test('a display of Forge-X that cannot read the stick is named', () => {
  const rules = { forgeX: true, startedOnce: true, forgeXReads: false, forgeXRuns: true };
  expect(stickContent(['a.gcode'], rules).text).toContain('Forge-X cannot read the stick');
  expect(stickContent(['a.gcode'], { ...rules, forgeXReads: true }).text).toBe('Start the print on the display.');
  expect(stickContent(['a.gcode'], { ...rules, forgeXRuns: false }).text).toBe('Start the print on the display.');
  expect(stickContent(['a.gcode'], { ...rules, forgeXRuns: false, off: true }).text).toBe('Start the real firmware, then the print on its display.');
  expect(stickContent(['a.gcode'], { ...rules, forgeXRuns: false, out: true }).text).toBe('Put the stick in, then start the print on the display.');
  expect(stickContent(['a.gcode'], { ...rules, forgeXRuns: false, out: true, off: true }).text).toStartWith('Put the stick in, start the real firmware');
  const pack = ['Adventurer5MPro-ForgeX-1.4.2.tgz'];
  expect(stickContent(pack, rules).text).toContain('cannot read a USB stick yet');
  expect(stickContent(pack, { ...rules, forgeXReads: true }).text).not.toContain('cannot read');
});
