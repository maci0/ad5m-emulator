// A step of a test's setup fails, a second late: its machine has had the time to
// open its disk. For cleanup.test.ts, given to Bun as --preload.
//
// LATE names the step: "connect" is a connection to a UNIX socket, "twin" the
// twin region, anything else a part of a command or a pattern for the console.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Connection } from './lib/connection.ts';
import { Console } from './lib/console.ts';
import { given } from './lib/paths.ts';
import { Twin } from './lib/twin.ts';

const step = given('LATE');
const late = async (): Promise<never> => {
  await Bun.sleep(1000);
  throw new Error('late setup');
};

if (step === 'connect') Connection.open = late;
else if (step === 'twin') Twin.open = late;
else {
  const { expect, run } = Console.prototype;
  Console.prototype.expect = function (pattern, seconds) {
    return pattern.source.includes(step) ? late() : expect.call(this, pattern, seconds);
  };
  Console.prototype.run = function (command, seconds) {
    return command.includes(step) ? late() : run.call(this, command, seconds);
  };
}
