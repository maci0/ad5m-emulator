/*
 * Board-level API of the AD5M plant: both motion controllers, the simulated
 * printer on their pins, and the serial lines between them.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef HW_AD5M_PLANT_API_H
#define HW_AD5M_PLANT_API_H

#include "hw/core/qdev.h"
#include "chardev/char.h"

#define TYPE_AD5M_PLANT "ad5m-plant"

typedef struct Ad5mBoardsConfig {
    const char *main_app;       /* Mainboard-*.bin */
    const char *eboard_boot;    /* IAP bootloader at 0x08000000 */
    const char *eboard_app;     /* Eboard-*.hex */
    Chardev *main_host;         /* far end of the mainboard host link */
    Chardev *eboard_host;       /* far end of the eboard host link */
} Ad5mBoardsConfig;

/*
 * Create both N32G455 SoCs and the plant as children of parent ("mainboard",
 * "eboard", "plant") and realize them. The twin must exist already.
 */
void ad5m_boards_create(Object *parent, const Ad5mBoardsConfig *cfg,
                        Error **errp);

/*
 * A serial cable between two emulated UARTs. Give *host to the T113 UART and
 * *mcu to ad5m_boards_create(). Bytes are copied to the twin UART ring under
 * twin_port. AD5M_FAULT_EBOARD_UART_CUT severs the cable of port 1.
 */
void ad5m_serial_cable(const char *name, int twin_port, Chardev **host,
                       Chardev **mcu);

#endif
