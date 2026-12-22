/* SPDX-License-Identifier: GPL-2.0-or-later */
/*
 * Entry of the emulator's own first stage loader. The boot ROM copies it to
 * SRAM at 0x20000 and jumps to the first word.
 *
 * Header: eGON format of the boot ROM (linux-sunxi.org/EGON, U-Boot
 * tools/sunxi_egon.c). bootarea.py fills in the length and the checksum.
 * The text at 0x30 is ours. It asks the ROM model
 * (qemu/overlay/hw/arm/ad5m/t113-brom.c) to do the work of the secure
 * firmware: non-secure SVC from here on, and QEMU answers PSCI.
 */
	.arch	armv7ve
	.section .start, "ax"
	.arm
	.global	_start
_start:
	b	reset
	.ascii	"eGON.BT0"
	.word	0x5f0a6c39		@ 0x0c checksum
	.word	0			@ 0x10 length
	.org	0x30
	.ascii	"ad5m-qemu-fw\0\0\0\0"
	.org	0x60
reset:
	cpsid	if
	ldr	sp, =__stack_top
	ldr	r0, =__bss_start
	ldr	r1, =__bss_end
	mov	r2, #0
1:	cmp	r0, r1
	strlo	r2, [r0], #4
	blo	1b
	bl	load
	bx	r0
	.ltorg
