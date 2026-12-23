// How long a start skips idle time.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Boot stage "both controllers configured", and the virtual time klippy needs from there until it is ready. */
export const STAGE_KLIPPER = 7;
const READY_NS = 5_000_000_000n;
/**
 * The stock software is ready after 34 virtual seconds. An installer waits for
 * the visitor instead, and the clock of the printer would run away.
 */
const LIMIT_NS = 120_000_000_000n;

/** One start of the printer, in virtual time from the first call of over(). */
export class FastStart {
  private limit: bigint | null = null;
  private ready: bigint | null = null;

  over(bootStage: number, vtimeNs: bigint): boolean {
    this.limit ??= vtimeNs + LIMIT_NS;
    // After a restart the stage of the run before is still there for a moment.
    if (bootStage < STAGE_KLIPPER) this.ready = null;
    else this.ready ??= vtimeNs + READY_NS;
    return vtimeNs >= this.limit || (this.ready !== null && vtimeNs >= this.ready);
  }
}
