// The loops of the guest that a helper runs in one go (patches 0210 and 0211)
// where the helper has to look twice: at another address than the one of the
// translation, and where reading the counter is not allowed.
//
// Skipped without the emulator (AD5M_QEMU).
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { delay, MOVED, walk } from './guests.ts';
import { available, Bench, wait } from './machine.ts';

let bench: Bench;
beforeEach(() => {
  bench = new Bench();
});
afterEach(() => bench.end());

/** What the guest says at its end: R for right, W for wrong. */
function says(name: string, code: Uint8Array): void {
  test.skipIf(!available)(name, async () => {
    const machine = await bench.start('loop', ['-kernel', bench.file('guest', code)]);
    await wait('the answer', () => machine.text() !== '');
    expect(machine.text()).toBe('R');
  }, 60_000);
}

says('the fill loop counts what is at its own address, not at that of the translation', MOVED);
says('the delay loop leaves the return addresses of the place where it runs', delay(0));
says('the delay loop reads no counter that is kept from it', delay(1));
says('the walk through a free list ends as instruction by instruction, in the same time', walk(0));
says('the walk counts what is at its own address, not at that of the translation', walk(1));
