// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * First stage loader of the emulated AD5M: DRAM on, U-Boot from the eMMC into
 * DRAM, jump. It replaces the vendor's boot0 in the published disk image. Built
 * with OPTEE it also loads that and starts it first; without, QEMU does its work.
 *
 * Only for the emulator. The DRAM controller gets a start command and no
 * timing, which is enough for the DRAM model and not for a real chip.
 *
 * Sources
 *   Clock gates, pin functions, SMHC and UART: D1 user manual; the same
 *     blocks are in Linux drivers/mmc/host/sunxi-mmc.c,
 *     drivers/pinctrl/sunxi/pinctrl-sun20i-d1.c and
 *     drivers/clk/sunxi-ng/ccu-sun20i-d1.c.
 *   DRAM controller start: U-Boot drivers/ram/sunxi/dram_sun20i_d1.c.
 *   Package and U-Boot header: private_toc.h and private_uboot.h of the
 *     U-Boot tree this is built with, both GPL-2.0-or-later.
 *   eMMC commands: JESD84-B51.
 */
#include <stdint.h>

typedef uint8_t u8;
typedef uint32_t u32;
#include "private_toc.h"
#include "private_uboot.h"

#define REG(addr)	(*(volatile uint32_t *)(addr))

#define PB_CFG0		REG(0x02000030)
#define PF_CFG0		REG(0x020000f0)
#define CCU(off)	REG(0x02001000 + (off))
#define PLL_LOCK	(1u << 28)
#define UART_BGR	REG(0x0200190c)
#define SMHC0_CLK	REG(0x02001830)
#define SMHC_BGR	REG(0x0200184c)

#define UART3(off)	REG(0x02500c00 + (off))
#define UART_LSR	0x14
#define LSR_THRE	(1u << 5)

#define DRAM_CTL(off)	REG(0x03103000 + (off))
#define DRAM_PIR	0x00
#define DRAM_PGSR0	0x10

#define SMHC(off)	REG(0x04020000 + (off))
#define SMHC_CTRL	0x00
#define SMHC_CLKDIV	0x04
#define SMHC_CTYPE	0x0c
#define SMHC_BLKSIZ	0x10
#define SMHC_BYTCNT	0x14
#define SMHC_CMD	0x18
#define SMHC_ARG	0x1c
#define SMHC_RESP0	0x20
#define SMHC_RINTSTS	0x38
#define SMHC_STATUS	0x3c
#define SMHC_FIFO	0x200
#define STATUS_EMPTY	(1u << 2)
#define INT_CMD_DONE	(1u << 2)
#define INT_DATA_OVER	(1u << 3)
#define INT_ERRORS	0xbbc2u		/* every error bit of RINTSTS */

#define CMD_START	(1u << 31)
#define CMD_CLOCK	(1u << 21)	/* only pass on the clock setting */
#define CMD_INIT	(1u << 15)	/* 80 clocks first */
#define CMD_STOP	(1u << 12)	/* CMD12 after the data */
#define CMD_WAIT	(1u << 13)
#define CMD_DATA	(1u << 9)
#define CMD_CRC		(1u << 8)
#define CMD_LONG	(1u << 7)
#define CMD_RESP	(1u << 6)
#define R1		(CMD_RESP | CMD_CRC)

#define SECTOR		512
#define SCRATCH		0x42000000u
#define PACKAGE_MAX	(8u << 20)
#define STORAGE_CARD0	1		/* storage_type of SMHC0 */
#define DRAM_MIB	128
#define ITEMS_MAX	8
#define POLL_LIMIT	10000000

static void pause(void)
{
	int n = 4000;

	asm volatile("1: subs %0, %0, #1; bne 1b" : "+r" (n) : : "cc");
}

static void put(const char *s)
{
	for (; *s; s++) {
		while (!(UART3(UART_LSR) & LSR_THRE))
			pause();	/* An emulator pays for each read. */
		UART3(0) = *s;
	}
}

static void __attribute__((noreturn)) die(const char *why)
{
	put("loader: ");
	put(why);
	put("\r\n");
	for (;;)
		__asm__ volatile("wfi");
}

static void poll(uintptr_t addr, uint32_t mask, const char *why)
{
	int i;

	for (i = 0; !(REG(addr) & mask); i++)
		if (i == POLL_LIMIT)
			die(why);
}

static void uart_init(void)
{
	PB_CFG0 = (PB_CFG0 & 0x00ffffff) | 0x77000000;	/* PB6, PB7: UART3 */
	UART_BGR |= 1u << 19 | 1u << 3;
	UART3(0x0c) = 0x83;				/* divisor access, 8n1 */
	UART3(0x00) = 13;				/* 24 MHz / 16 / 115200 */
	UART3(0x04) = 0;
	UART3(0x0c) = 0x03;
	UART3(0x08) = 0x05;				/* FIFOs on; keys received so far stay */
}

static void clock_init(void)
{
	/* Match boot0 PLL/bus setup (BSP drivers/clk/sunxi-ng/ccu-sun8iw20.c). */
	CCU(0x000) = 0xf8002900u;	/* PLL_CPUX 1008 MHz */
	poll((uintptr_t)&CCU(0x000), PLL_LOCK, "PLL_CPUX");
	CCU(0x010) = 0xf8004100u;	/* PLL_DDR0 1584 MHz (792 MHz DDR3) */
	poll((uintptr_t)&CCU(0x010), PLL_LOCK, "PLL_DDR0");
	CCU(0x020) = 0xf8216300u;	/* PLL_PERIPH0 1200 MHz (2x) */
	poll((uintptr_t)&CCU(0x020), PLL_LOCK, "PLL_PERIPH0");
	CCU(0x040) = 0xc8006203u;	/* PLL_VIDEO0 */
	CCU(0x048) = 0xc8006203u;	/* PLL_VIDEO1 */
	CCU(0x058) = 0xc8002301u;	/* PLL_VE */
	CCU(0x078) = 0xc8142a01u;	/* PLL_AUDIO0 */
	CCU(0x080) = 0xc8841a00u;	/* PLL_AUDIO1 */
	CCU(0x500) = 0x03000301u;	/* CPU_AXI: PLL_CPUX 1008 MHz */
	CCU(0x510) = 0x03000002u;	/* PSI_AHB: 200 MHz */
	CCU(0x520) = 0x03000102u;	/* APB0: 100 MHz */
}

static void dram_init(void)
{
	DRAM_CTL(DRAM_PIR) = 1;
	poll((uintptr_t)&DRAM_CTL(DRAM_PGSR0), 1, "DRAM");
}

static uint32_t command(uint32_t cmd, uint32_t arg)
{
	SMHC(SMHC_RINTSTS) = ~0u;
	SMHC(SMHC_ARG) = arg;
	SMHC(SMHC_CMD) = CMD_START | cmd;
	poll((uintptr_t)&SMHC(SMHC_RINTSTS), INT_CMD_DONE | INT_ERRORS, "eMMC");
	if (SMHC(SMHC_RINTSTS) & INT_ERRORS)
		die("eMMC command");
	return SMHC(SMHC_RESP0);
}

static void card_init(void)
{
	int i;

	PF_CFG0 = 0x00222222;				/* PF0 to PF5: SDC0 */
	SMHC0_CLK = 1u << 31;				/* 24 MHz */
	SMHC_BGR |= 1u << 16 | 1u << 0;
	SMHC(SMHC_CTRL) = 7;				/* reset */
	for (i = 0; SMHC(SMHC_CTRL) & 7; i++)
		if (i == POLL_LIMIT)
			die("eMMC reset");
	SMHC(SMHC_CTYPE) = 0;				/* 1 data line */
	SMHC(SMHC_CLKDIV) = 1u << 16 | 30;		/* 400 kHz */
	SMHC(SMHC_CMD) = CMD_START | CMD_CLOCK | CMD_WAIT;
	for (i = 0; SMHC(SMHC_CMD) & CMD_START; i++)
		if (i == POLL_LIMIT)
			die("eMMC clock");

	command(CMD_INIT | 0, 0);
	for (i = 0; !(command(CMD_RESP | 1, 0x40ff8080) >> 31); i++)
		if (i == 100000)
			die("eMMC does not start");
	command(CMD_RESP | CMD_LONG | CMD_CRC | 2, 0);
	command(R1 | 3, 1 << 16);
	command(R1 | 7, 1 << 16);
	/* Switch eMMC to 4-bit bus width (EXT_CSD[183] BUS_WIDTH = 1) and 25 MHz. */
	command(R1 | 6, 0x03b70100u);
	SMHC(SMHC_CTYPE) = 1;				/* 4 data lines */
	SMHC0_CLK = (1u << 31) | (1u << 24) | (1u << 8) | 11u; /* 600 / 2 / 12 = 25 MHz */
	SMHC(SMHC_CLKDIV) = 1u << 16;
	SMHC(SMHC_CMD) = CMD_START | CMD_CLOCK | CMD_WAIT;
	for (i = 0; SMHC(SMHC_CMD) & CMD_START; i++)
		if (i == POLL_LIMIT)
			die("eMMC clock");
}

static void read_card(uint32_t sector, void *to, uint32_t bytes)
{
	uint32_t *word = to;
	uint32_t i;

	SMHC(SMHC_CTRL) = 1u << 31;			/* data by CPU access */
	SMHC(SMHC_BLKSIZ) = SECTOR;
	SMHC(SMHC_BYTCNT) = bytes;
	command(R1 | CMD_DATA | CMD_STOP | CMD_WAIT | 18, sector);
	for (i = 0; i < bytes / 4; i++) {
		int left = POLL_LIMIT;

		while (SMHC(SMHC_STATUS) & STATUS_EMPTY)
			if (!--left)
				die("eMMC data");
		word[i] = SMHC(SMHC_FIFO);
	}
	poll((uintptr_t)&SMHC(SMHC_RINTSTS), INT_DATA_OVER, "eMMC data end");
}

/* Whether the package at sector is complete; it is then at SCRATCH. */
static int read_package(uint32_t sector)
{
	const sbrom_toc1_head_info_t *head = (void *)SCRATCH;
	const uint32_t *word = (void *)SCRATCH;
	uint32_t i, sum = STAMP_VALUE;

	read_card(sector, (void *)SCRATCH, SECTOR);
	if (head->magic != TOC_MAIN_INFO_MAGIC || !head->items_nr ||
	    head->items_nr > ITEMS_MAX || head->valid_len % SECTOR ||
	    head->valid_len < 2 * SECTOR || head->valid_len > PACKAGE_MAX)
		return 0;
	read_card(sector, (void *)SCRATCH, head->valid_len);
	for (i = 0; i < head->valid_len / 4; i++)
		sum += word[i];
	return sum - head->add_sum == head->add_sum;
}

/* Copies an item to its address and returns that. */
static uint32_t load_item(const char *name, uint32_t least)
{
	const sbrom_toc1_head_info_t *head = (void *)SCRATCH;
	const sbrom_toc1_item_info_t *item = (void *)(head + 1);
	const sbrom_toc1_item_info_t *end = item + head->items_nr;
	const uint32_t *from;
	uint32_t *to;
	uint32_t i;

	for (; item < end; item++) {
		for (i = 0; name[i] && item->name[i] == name[i]; i++)
			;
		if (!name[i] && !item->name[i])
			break;
	}
	if (item == end || item->data_offset % 4 ||
	    item->data_offset > head->valid_len ||
	    item->data_len > head->valid_len - item->data_offset ||
	    item->data_len < least)
		die(name);
	from = (const void *)(SCRATCH + item->data_offset);
	to = (uint32_t *)item->run_addr;
	for (i = 0; i < (item->data_len + 3) / 4; i++)
		to[i] = from[i];
	return item->run_addr;
}

#ifdef OPTEE
/*
 * OP-TEE stops unless the loader names the chips it was made for. Place and
 * form: struct spare_optee_head of the vendor's loader source (szemzoa/
 * sun8iw20_spl, include/private_tee.h) and check_hardware_info() of
 * ad5m-decomp. This loader is for one, the emulated T113: 0x6000 in its SID.
 */
#define CHIP_INFO	236
#define CHIP_MASK	0xe9

static void name_chip(uint32_t optee)
{
	static const u8 info[] = {
		0, 0x50 | 2, 'A', 'W', 0x60 ^ CHIP_MASK, 0x00 ^ CHIP_MASK,
	};
	u32 i;

	for (i = 0; i < sizeof(info); i++)
		((u8 *)(optee + CHIP_INFO))[i] = info[i];
}
#endif

/* First program in the low word (r0), U-Boot in the high one (r1). */
uint64_t load(void)
{
	struct spare_boot_head_t *uboot;
	uint32_t entry, first;

	uart_init();
	put("\r\nad5m-emulator loader\r\n");
	clock_init();
	dram_init();
	card_init();
	if (!read_package(UBOOT_START_SECTOR_IN_SDMMC) &&
	    !read_package(UBOOT_BACKUP_START_SECTOR_IN_SDMMC))
		die("no U-Boot package");

	entry = first = load_item("u-boot", sizeof(*uboot));
#ifdef OPTEE
	first = load_item("optee", 2 * SECTOR);
	name_chip(first);
#endif
	uboot = (void *)entry;
	uboot->boot_data.work_mode = WORK_MODE_BOOT;
	uboot->boot_data.storage_type = STORAGE_CARD0;
	uboot->boot_data.uart_port = 3;
	uboot->boot_data.dram_scan_size = DRAM_MIB;
	uboot->boot_data.boot_package_size =
		((const sbrom_toc1_head_info_t *)SCRATCH)->valid_len;
#ifdef OPTEE
	uboot->boot_data.secureos_exist = 1;
#else
	uboot->boot_data.secureos_exist = 0;
#endif
	uboot->boot_data.monitor_exist = 0;
	put(first == entry ? "starting U-Boot\r\n" : "starting OP-TEE\r\n");
	return (uint64_t)entry << 32 | first;
}
