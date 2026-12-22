/* SPDX-License-Identifier: GPL-2.0-or-later */
/* SRAM A1 and C: 0x20000 to 0x4ffff. The boot ROM model fills up to 192 KiB. */
ENTRY(_start)
SECTIONS
{
	. = 0x20000;
	.text : { *(.start) *(.text*) *(.rodata*) *(.data*) . = ALIGN(4); }
	.bss (NOLOAD) : {
		__bss_start = .;
		*(.bss*) *(COMMON)
		. = ALIGN(4);
		__bss_end = .;
	}
	__stack_top = 0x50000;
	/DISCARD/ : { *(.ARM.exidx*) *(.ARM.extab*) *(.comment) *(.note*) }
}
