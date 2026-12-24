/*
 * eboard_iap.c - Clean-room drop-in 64-KiB IAP bootloader for AD5M Eboard (N32G455)
 *
 * Wire-compatible with FlashForge's stock IAPCommand, boot_eboard_mcu,
 * djvalic/kiln-os flash_iap.py, and stock Eboard-20231012.hex (@ 0x08010000).
 *
 * NOTE: This is a CLEAN-ROOM GCC drop-in replacement built from the documented
 * wire protocol and N32G455 register manual. The wire behaviour was matched to
 * black-box recordings of the factory bootloader (tests/mcu/iap_probe.py).
 *
 * Protocol summary:
 *   - Flash layout: 0x08000000..0x0800FFFF (64 KiB IAP) | 0x08010000..0x0807FFFF (app)
 *   - Warm-reset bypass: if BKP_DAT1 (0x40006C04) == 0x1234 and app is valid,
 *     clear BKP_DAT1 and jump directly to 0x08010000 (supports FIRMWARE_RESTART).
 *   - USART1 (PA9 TX / PA10 RX) @ 115200 8E1 (8 data bits + even parity = 9-bit WL=1).
 *   - Input is taken in bursts: bytes without a gap, ended by an idle line. A
 *     command is a burst of 1 byte, a block a burst of 1030 bytes. Any other
 *     burst is dropped without a reply.
 *   - Banner state: "Ready.\r\n" every 500 ms.
 *   - 'A' (0x41) in the banner state: ACK (0x06), then jump to 0x08010000 if the
 *     app header is valid. If not, ACK repeats and only EOT is accepted.
 *   - 'C' (0x43) in the banner state: ACK, erase the first 160 KiB of the app
 *     region, then take blocks without a time limit. 'A' and 'C' are ignored.
 *       [0]=0x01 (SOH) | [1]=seq | [2..3]=valid_len(LE) | [4..1027]=data(1024 B) |
 *       [1028..1029]=CRC-16-CCITT/XMODEM(LE, poly 0x1021, init 0x0000)
 *     seq and valid_len are not checked. Each good block is stored whole at the
 *     next address, then ACK. After a wrong CRC or a flash error NAK (0x15)
 *     repeats without pause until a good block or EOT. A block past the end of
 *     flash is dropped without a reply.
 *     With IAP_NAK_ONCE defined as 1 NAK is sent once per bad block. The stock
 *     flasher resends a block for each NAK byte it reads: after one damaged
 *     byte the repeated NAK keeps its blocks back to back, no burst ends, and
 *     the download never finishes, with this bootloader and with the factory's.
 *   - EOT (0x04) in any state: ACK twice (once if it ends a NAK), system reset.
 *
 * Where the factory bootloader damages the application or hangs, this one does
 * not follow: during NAK a short burst does not store a block of zeros, a flash
 * error is not acknowledged, flash after the first 160 KiB is erased when a
 * block needs it, and EOT still works after a block past the end of flash.
 *
 * Source: https://github.com/maci0/ad5m-decomp, lab/mcu-rebrew/src/eboard_iap,
 * commit d64a833ab19e1e1b29392ee61293ac9fb812629e. Changed here: WFI while
 * waiting for a byte, PRIMASK clear at the jump to the application, and the
 * wire behaviour of the factory bootloader.
 *
 * Copyright (c) 2026 Marcel W. Wysocki
 * SPDX-License-Identifier: MIT
 */

#include <stdint.h>

/* -------------------------------------------------------------------------
 * Memory Map & Application Bounds (Nationstech N32G455, 512 KiB Flash)
 * ------------------------------------------------------------------------- */
#define IAP_FLASH_BASE      0x08000000UL
#define APP_FLASH_BASE      0x08010000UL
#define APP_FLASH_END       0x08080000UL
#define APP_ERASE_END       0x08038000UL /* 'C' erases up to here */
#define FLASH_PAGE_SIZE     0x00000800UL /* 2 KiB per page */

#define SRAM_BASE           0x20000000UL
#define SRAM_END            0x20020000UL /* valid initial SP: SRAM_BASE < SP <= SRAM_END */

#define BKP_MAGIC_SKIP_IAP  0x1234U

/* -------------------------------------------------------------------------
 * Wire Protocol Constants (115200 8E1)
 * ------------------------------------------------------------------------- */
#define PROTO_SOH           0x01U
#define PROTO_EOT           0x04U
#define PROTO_ACK           0x06U
#define PROTO_NAK           0x15U
#define PROTO_CMD_BOOT      0x41U /* 'A' */
#define PROTO_CMD_SYNC      0x43U /* 'C' */

#define BLOCK_DATA_SIZE     1024U
#define BLOCK_HEAD_SIZE     4U
#define BLOCK_SIZE          (BLOCK_HEAD_SIZE + BLOCK_DATA_SIZE + 2U)

#ifndef IAP_NAK_ONCE
#define IAP_NAK_ONCE 0
#endif

#define BANNER_MS           500U
/* The factory repeats ACK 4.8 times per banner period. */
#define NO_APP_ACK_MS       100U
/* An 'A' sent at once after the ACK of EOT is lost, as with the factory. */
#define EOT_DEAF_MS         20U

/* -------------------------------------------------------------------------
 * Hardware Registers (verified against N32G45x User Manual & n32g45x_regs.h)
 * ------------------------------------------------------------------------- */
#define SCB_VTOR            (*(volatile uint32_t *)0xE000ED08UL)
#define SCB_AIRCR           (*(volatile uint32_t *)0xE000ED0CUL)
#define SCB_ICSR            (*(volatile uint32_t *)0xE000ED04UL)
#define NVIC_ISER1          (*(volatile uint32_t *)0xE000E104UL)
#define NVIC_ICER1          (*(volatile uint32_t *)0xE000E184UL)
#define NVIC_ICPR1          (*(volatile uint32_t *)0xE000E284UL)
#define SYST_CSR            (*(volatile uint32_t *)0xE000E010UL)
#define SYST_RVR            (*(volatile uint32_t *)0xE000E014UL)
#define SYST_CVR            (*(volatile uint32_t *)0xE000E018UL)

#define RCC_APB2PCLKEN      (*(volatile uint32_t *)0x40021018UL)
#define RCC_APB1PCLKEN      (*(volatile uint32_t *)0x4002101CUL)

#define PWR_CTRL            (*(volatile uint32_t *)0x40007000UL)
#define BKP_DAT1            (*(volatile uint16_t *)0x40006C04UL)

#define GPIOA_PH_CFG        (*(volatile uint32_t *)0x40010804UL)
#define GPIOA_POD           (*(volatile uint32_t *)0x4001080CUL)

#define USART1_STS          (*(volatile uint16_t *)0x40013800UL)
#define USART1_DAT          (*(volatile uint16_t *)0x40013804UL)
#define USART1_BRCF         (*(volatile uint16_t *)0x40013808UL)
#define USART1_CTRL1        (*(volatile uint16_t *)0x4001380CUL)
#define USART1_CTRL2        (*(volatile uint16_t *)0x40013810UL)
#define USART1_CTRL3        (*(volatile uint16_t *)0x40013814UL)

#define FLASH_KEY           (*(volatile uint32_t *)0x40022004UL)
#define FLASH_STS           (*(volatile uint32_t *)0x4002200CUL)
#define FLASH_CTRL          (*(volatile uint32_t *)0x40022010UL)
#define FLASH_ADD           (*(volatile uint32_t *)0x40022014UL)

#define SCB_AIRCR_SYSRESET  0x05FA0004UL /* VECTKEY | SYSRESETREQ */
#define SCB_ICSR_PENDSTCLR  (1UL << 25)
#define NVIC1_USART1        (1UL << 5) /* IRQ 37 */

#define USART_STS_ORE       (1U << 3)
#define USART_STS_IDLE      (1U << 4)
#define USART_STS_RXDNE     (1U << 5)
#define USART_STS_TXC       (1U << 6)
#define USART_STS_TXDE      (1U << 7)
#define USART_CTRL1_TXDEIEN (1U << 7)

#define FLASH_STS_BUSY      0x00000001UL
#define FLASH_STS_ERR_MASK  0x0000005CUL /* PG | PV | WRP | EV */
#define FLASH_STS_CLR_MASK  0x0000007CUL

#define FLASH_CTRL_PG       0x00000001UL
#define FLASH_CTRL_PER      0x00000002UL
#define FLASH_CTRL_START    0x00000040UL
#define FLASH_CTRL_LOCK     0x00000080UL

/* HSI = 8 MHz default after reset: 1 ms = 8,000 ticks */
#define HSI_HZ              8000000UL
#define TICKS_PER_MS        (HSI_HZ / 1000UL)

/* Code that runs while the flash is busy: a fetch from flash would stall the
 * core until the end of the erase, and bytes would be lost. */
#define RAM_CODE            __attribute__((section(".ramfunc"), noinline))

/* Linker symbols */
extern uint32_t _estack;
extern uint32_t _sidata, _sdata, _edata, _sbss, _ebss;

void Reset_Handler(void);
static void Default_Handler(void);

/* -------------------------------------------------------------------------
 * Minimal Cortex-M4F Vector Table (16 core exceptions)
 * ------------------------------------------------------------------------- */
__attribute__((section(".isr_vector"), used))
const uint32_t g_pfnVectors[16] = {
    (uint32_t)&_estack,
    (uint32_t)Reset_Handler,
    (uint32_t)Default_Handler, /* NMI */
    (uint32_t)Default_Handler, /* HardFault */
    (uint32_t)Default_Handler, /* MemManage */
    (uint32_t)Default_Handler, /* BusFault */
    (uint32_t)Default_Handler, /* UsageFault */
    0, 0, 0, 0,
    (uint32_t)Default_Handler, /* SVCall */
    (uint32_t)Default_Handler, /* DebugMon */
    0,
    (uint32_t)Default_Handler, /* PendSV */
    (uint32_t)Default_Handler  /* SysTick */
};

static void Default_Handler(void) {
    for (;;) {
        __asm__ volatile("nop");
    }
}

/* -------------------------------------------------------------------------
 * Timing Helpers (SysTick @ 8 MHz HSI, 1 ms)
 * ------------------------------------------------------------------------- */
static void systick_init(void) {
    SYST_CSR = 0;
    SYST_RVR = TICKS_PER_MS - 1UL;
    SYST_CVR = 0;
    /* TICKINT ends WFI. PRIMASK is set, so no handler runs. */
    __asm__ volatile("cpsid i" ::: "memory");
    SYST_CSR = 0x07UL; /* ENABLE | TICKINT | CLKSOURCE=HCLK */
}

/* True once per elapsed millisecond. */
static int systick_elapsed(void) {
    return (SYST_CSR & (1UL << 16)) != 0UL;
}

/* -------------------------------------------------------------------------
 * Sleep until the next USART1 event or SysTick. Call wake_clear() before the
 * test of the USART1 flags and COUNTFLAG: an event after it stays pending and
 * ends the WFI at once. The USART1 request is a level, so the clear cannot
 * remove the request of a byte that is still unread (Armv7-M rule R_CVJS).
 * ------------------------------------------------------------------------- */
#ifndef IAP_BEFORE_WFI
#define IAP_BEFORE_WFI() /* tests/mcu widens the gap before WFI here */
#endif

static void wake_clear(void) {
    SCB_ICSR = SCB_ICSR_PENDSTCLR;
    NVIC_ICPR1 = NVIC1_USART1;
}

static void wake_wait(void) {
    IAP_BEFORE_WFI();
    __asm__ volatile("dsb sy\n\twfi" ::: "memory");
}

/* -------------------------------------------------------------------------
 * USART1 Helpers (PA9 TX / PA10 RX @ 115200 8E1 on 8 MHz HSI)
 * ------------------------------------------------------------------------- */
static void usart1_init(void) {
    /* Enable AFIO (bit 0), GPIOA (bit 2), USART1 (bit 14) on APB2 */
    RCC_APB2PCLKEN |= (1UL << 0) | (1UL << 2) | (1UL << 14);

    /* PA9 = AF Push-Pull 50 MHz (0xB), PA10 = Input Pull-Up (0x8) */
    uint32_t ph = GPIOA_PH_CFG;
    ph &= ~(0xFFUL << 4);
    ph |= (0x8BUL << 4);
    GPIOA_PH_CFG = ph;
    GPIOA_POD |= (1UL << 10); /* Pull-up on RX (PA10) */

    /* 8,000,000 / (16*115,200) = 4.3403 -> mantissa 4, frac 5 -> BRR 0x0045 */
    USART1_CTRL1 = 0;
    USART1_CTRL2 = 0;
    USART1_CTRL3 = 0;
    USART1_BRCF = 0x0045U;
    /* UE (13) | WL=9bit (12) | PCEN (10, even parity PSEL=0) | RXDNEIEN (5) |
     * IDLEIEN (4) | TXEN (3) | RXEN (2) */
    USART1_CTRL1 = (uint16_t)((1U << 13) | (1U << 12) | (1U << 10) | (1U << 5) |
                              (1U << 4) | (1U << 3) | (1U << 2));
    NVIC_ISER1 = NVIC1_USART1;
}

static uint8_t g_rx_buf[BLOCK_SIZE];
static uint32_t g_rx_len; /* bytes so far, BLOCK_SIZE + 1 for a burst to drop */
static uint32_t g_burst;  /* length of the finished burst in g_rx_buf, or 0 */

/* Call at least once per byte time (95 us). While g_burst is set the buffer is
 * kept, and a burst that starts in that time is dropped. RXDNE and IDLE are
 * only seen together after a late call: the byte is then the last of its
 * burst. */
RAM_CODE static void rx_poll(void) {
    uint32_t sts = USART1_STS;
    if (sts & (USART_STS_RXDNE | USART_STS_IDLE | USART_STS_ORE)) {
        uint8_t b = (uint8_t)USART1_DAT; /* clears the flags read above */
        if (sts & USART_STS_RXDNE) {
            if (g_burst == 0U && g_rx_len < BLOCK_SIZE) {
                g_rx_buf[g_rx_len++] = b;
            } else {
                g_rx_len = BLOCK_SIZE + 1U;
            }
        }
    }
    if (sts & USART_STS_IDLE) {
        if (g_burst == 0U) {
            g_burst = g_rx_len;
        }
        g_rx_len = 0;
    }
}

static void usart1_tx_byte(uint8_t b) {
    while ((USART1_STS & USART_STS_TXDE) == 0U) {
        rx_poll();
    }
    USART1_DAT = b;
}

static void usart1_tx_flush(void) {
    while ((USART1_STS & USART_STS_TXC) == 0U) {
        rx_poll();
    }
}

static void usart1_tx_str(const char *s) {
    while (*s) {
        usart1_tx_byte((uint8_t)*s++);
    }
}

/* -------------------------------------------------------------------------
 * CRC-16-CCITT / XMODEM (poly 0x1021, init 0x0000)
 * ------------------------------------------------------------------------- */
static uint16_t crc16_ccitt(const uint8_t *data, uint32_t len) {
    uint16_t crc = 0x0000U;
    for (uint32_t i = 0; i < len; i++) {
        rx_poll();
        crc ^= (uint16_t)((uint16_t)data[i] << 8);
        for (int b = 0; b < 8; b++) {
            if (crc & 0x8000U) {
                crc = (uint16_t)((crc << 1) ^ 0x1021U);
            } else {
                crc = (uint16_t)(crc << 1);
            }
        }
    }
    return crc;
}

/* -------------------------------------------------------------------------
 * N32G455 Internal Flash Programming (App Region >= 0x08010000 Only)
 * ------------------------------------------------------------------------- */
static void flash_unlock(void) {
    FLASH_KEY = 0x45670123UL;
    FLASH_KEY = 0xCDEF89ABUL;
}

static void flash_lock(void) {
    FLASH_CTRL |= FLASH_CTRL_LOCK;
}

/* The emulator never shows a busy flash: the line is polled then too. */
RAM_CODE static int flash_wait_ready(void) {
    uint32_t polls = 0x00040000UL;
    do {
        rx_poll();
        if (polls-- == 0UL) {
            return 0;
        }
    } while ((FLASH_STS & FLASH_STS_BUSY) != 0UL);
    return (FLASH_STS & FLASH_STS_ERR_MASK) == 0UL;
}

/* FLASH_CTRL_PER: erase the page at addr. FLASH_CTRL_PG: program word. */
RAM_CODE static int flash_run(uint32_t op, uint32_t addr, uint32_t word) {
    if (addr < APP_FLASH_BASE || addr >= APP_FLASH_END || (addr & 3UL) != 0UL) {
        return 0; /* Never touch the 64-KiB IAP slot */
    }
    FLASH_STS |= FLASH_STS_CLR_MASK;
    if (!flash_wait_ready()) {
        return 0;
    }
    FLASH_CTRL |= op;
    if (op == FLASH_CTRL_PER) {
        FLASH_ADD = addr;
        FLASH_CTRL |= FLASH_CTRL_START;
    } else {
        *(volatile uint32_t *)addr = word;
    }
    int ok = flash_wait_ready();
    FLASH_CTRL &= ~op;
    return ok;
}

static int flash_program(uint32_t addr, const uint8_t *data) {
    for (uint32_t i = 0; i < BLOCK_DATA_SIZE; i += 4U) {
        uint32_t word = (uint32_t)data[i] | ((uint32_t)data[i + 1U] << 8) |
                        ((uint32_t)data[i + 2U] << 16) |
                        ((uint32_t)data[i + 3U] << 24);
        if (!flash_run(FLASH_CTRL_PG, addr + i, word) ||
            *(volatile uint32_t *)(addr + i) != word) {
            return 0;
        }
    }
    return 1;
}

static int flash_is_blank(uint32_t addr) {
    for (uint32_t i = 0; i < BLOCK_DATA_SIZE; i += 4U) {
        rx_poll();
        if (*(volatile uint32_t *)(addr + i) != 0xFFFFFFFFUL) {
            return 0;
        }
    }
    return 1;
}

/* The page is erased first if the block is not blank (after APP_ERASE_END) or
 * the last try failed. The first block of the page is already acknowledged
 * when the second one arrives, so it is programmed again from RAM. */
static int flash_store_block(uint32_t addr, const uint8_t *data) {
    static uint8_t first[BLOCK_DATA_SIZE];
    static int failed;
    uint32_t page = addr & ~(FLASH_PAGE_SIZE - 1UL);

    if (addr == page) {
        for (uint32_t i = 0; i < BLOCK_DATA_SIZE; i++) {
            rx_poll();
            first[i] = data[i];
        }
    }
    int ok = 1;
    if (failed || !flash_is_blank(addr)) {
        ok = flash_run(FLASH_CTRL_PER, page, 0) &&
             (addr == page || flash_program(page, first));
    }
    ok = ok && flash_program(addr, data);
    failed = !ok;
    return ok;
}

/* -------------------------------------------------------------------------
 * Application Validation & Jump (0x08010000)
 * ------------------------------------------------------------------------- */
static int app_is_valid(void) {
    uint32_t sp = *(volatile uint32_t *)(APP_FLASH_BASE + 0UL);
    uint32_t rv = *(volatile uint32_t *)(APP_FLASH_BASE + 4UL);
    if (sp <= SRAM_BASE || sp > SRAM_END || (sp & 3UL) != 0UL) {
        return 0;
    }
    if ((rv & 1UL) == 0UL || rv < APP_FLASH_BASE || rv >= APP_FLASH_END) {
        return 0;
    }
    return 1;
}

static void jump_to_app(void) {
    uint32_t sp = *(volatile uint32_t *)(APP_FLASH_BASE + 0UL);
    uint32_t rv = *(volatile uint32_t *)(APP_FLASH_BASE + 4UL);

    /* Hand over as after a reset: no interrupt enabled or pending, PRIMASK
     * clear. The read makes sure USART1 has dropped its request. */
    __asm__ volatile("cpsid i" ::: "memory");
    SYST_CSR = 0;
    (void)SYST_CSR; /* clears COUNTFLAG */
    USART1_CTRL1 = 0;
    (void)USART1_CTRL1;
    NVIC_ICER1 = NVIC1_USART1;
    wake_clear();
    SCB_VTOR = APP_FLASH_BASE;
    __asm__ volatile("dsb sy\n\tisb sy" ::: "memory");

    __asm__ volatile(
        "msr msp, %0\n\t"
        "cpsie i\n\t"
        "bx  %1\n\t"
        :
        : "r"(sp), "r"(rv)
        : "memory");
    for (;;) {
    }
}

/* -------------------------------------------------------------------------
 * Backup Domain Check (BKP_DAT1 == 0x1234 warm-reset bypass)
 * ------------------------------------------------------------------------- */
static int check_and_clear_bkp_bypass(void) {
    RCC_APB1PCLKEN |= (1UL << 28) | (1UL << 27); /* PWREN | BKPEN */
    PWR_CTRL |= (1UL << 8);                      /* DBKP write enable */
    if (BKP_DAT1 == BKP_MAGIC_SKIP_IAP) {
        BKP_DAT1 = 0U;
        return 1;
    }
    return 0;
}

/* -------------------------------------------------------------------------
 * Commands and Blocks
 * ------------------------------------------------------------------------- */
enum state { STATE_BANNER, STATE_NO_APP, STATE_DOWNLOAD };

static enum state g_state;
static uint32_t g_ms; /* since the last banner or repeated ACK */
static uint32_t g_write_addr;
static int g_nak; /* NAK repeats; TXDE then ends the WFI */

static void set_nak(int on) {
    g_nak = on;
    if (on) {
        USART1_CTRL1 |= USART_CTRL1_TXDEIEN;
    } else {
        USART1_CTRL1 &= (uint16_t)~USART_CTRL1_TXDEIEN;
    }
}

static void end_session(void) {
    if (!g_nak) {
        usart1_tx_byte(PROTO_ACK);
    }
    set_nak(0);
    usart1_tx_byte(PROTO_ACK);
    usart1_tx_flush();
    for (uint32_t ms = 0; ms < EOT_DEAF_MS;) {
        wake_clear();
        ms += (uint32_t)systick_elapsed();
        rx_poll();
        wake_wait();
    }
    __asm__ volatile("dsb sy" ::: "memory");
    SCB_AIRCR = SCB_AIRCR_SYSRESET;
    __asm__ volatile("dsb sy" ::: "memory");
    for (;;) {
    }
}

static void start_download(void) {
    usart1_tx_byte(PROTO_ACK);
    g_state = STATE_DOWNLOAD;
    g_write_addr = APP_FLASH_BASE;
    /* A page that fails is erased again when its block arrives. */
    flash_unlock();
    for (uint32_t a = APP_FLASH_BASE; a < APP_ERASE_END; a += FLASH_PAGE_SIZE) {
        if (!flash_run(FLASH_CTRL_PER, a, 0)) {
            break;
        }
    }
    flash_lock();
}

static void handle_command(uint8_t cmd) {
    if (cmd == PROTO_EOT) {
        end_session();
    }
    if (g_state != STATE_BANNER) {
        return;
    }
    if (cmd == PROTO_CMD_BOOT) {
        usart1_tx_byte(PROTO_ACK);
        if (app_is_valid()) {
            usart1_tx_flush();
            jump_to_app();
        }
        g_state = STATE_NO_APP;
        g_ms = 0;
    } else if (cmd == PROTO_CMD_SYNC) {
        start_download();
    }
}

static void handle_block(void) {
    const uint8_t *data = &g_rx_buf[BLOCK_HEAD_SIZE];
    uint16_t crc = (uint16_t)(data[BLOCK_DATA_SIZE] |
                              ((uint16_t)data[BLOCK_DATA_SIZE + 1U] << 8));

    if (g_state != STATE_DOWNLOAD || g_rx_buf[0] != PROTO_SOH ||
        g_write_addr >= APP_FLASH_END) {
        return;
    }
    int ok = crc16_ccitt(data, BLOCK_DATA_SIZE) == crc;
    if (ok) {
        flash_unlock();
        ok = flash_store_block(g_write_addr, data);
        flash_lock();
    }
    set_nak(!ok);
    if (ok) {
        g_write_addr += BLOCK_DATA_SIZE;
        usart1_tx_byte(PROTO_ACK);
    }
}

/* -------------------------------------------------------------------------
 * Entry Point
 * ------------------------------------------------------------------------- */
void Reset_Handler(void) {
    /* Copy .data and zero .bss */
    uint32_t *src = &_sidata;
    uint32_t *dst = &_sdata;
    while (dst < &_edata) {
        *dst++ = *src++;
    }
    for (dst = &_sbss; dst < &_ebss; dst++) {
        *dst = 0;
    }

    SCB_VTOR = IAP_FLASH_BASE;

    /* Warm-reset bypass: Klipper FIRMWARE_RESTART writes 0x1234 to BKP_DAT1 */
    if (check_and_clear_bkp_bypass() && app_is_valid()) {
        jump_to_app();
    }

    systick_init();
    usart1_init();

    g_ms = BANNER_MS;
    for (;;) {
        wake_clear();
        g_ms += (uint32_t)systick_elapsed();
        if (g_state == STATE_BANNER && g_ms >= BANNER_MS) {
            g_ms = 0;
            usart1_tx_str("Ready.\r\n");
        } else if (g_state == STATE_NO_APP && g_ms >= NO_APP_ACK_MS) {
            g_ms = 0;
            usart1_tx_byte(PROTO_ACK);
        } else if (g_nak && (USART1_STS & USART_STS_TXDE)) {
            USART1_DAT = PROTO_NAK;
            if (IAP_NAK_ONCE) {
                set_nak(0);
            }
        }
        rx_poll();
        uint32_t len = g_burst;
        if (len == 0U) {
            wake_wait();
            continue;
        }
        if (len == 1U) {
            /* Free the buffer first: a block may arrive during the erase. */
            g_burst = 0;
            handle_command(g_rx_buf[0]);
        } else {
            if (len == BLOCK_SIZE) {
                handle_block();
            }
            g_burst = 0;
        }
    }
}
