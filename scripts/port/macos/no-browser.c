/*
 * twin.c calls this function of the browser build only if it exists. The linker
 * of macOS does not accept a weak name that nothing defines.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include <stdint.h>

void wasm_bridge_tick(int64_t now);
void wasm_bridge_tick(int64_t now)
{
}
