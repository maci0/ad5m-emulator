/*
 * eboard_iap.ld - Clean-room 64-KiB Eboard IAP Bootloader Linker Script (N32G455)
 *
 * FLASH: 0x08000000 (64 KiB reserved bootloader slot; app lives at 0x08010000)
 * SRAM:  0x20000000 (128 KiB, _estack = 0x20020000)
 *
 * Source: https://github.com/maci0/ad5m-decomp, lab/mcu-rebrew/linker, commit
 * d47a4efd6957e920a47c188ee636cd4ace9bdab2. Changed here: .ramfunc in RAM.
 *
 * Copyright (c) 2026 Marcel W. Wysocki
 * SPDX-License-Identifier: MIT
 */

ENTRY(Reset_Handler)

_estack = ORIGIN(RAM) + LENGTH(RAM); /* 0x20020000 */

MEMORY
{
    FLASH (rx)  : ORIGIN = 0x08000000, LENGTH = 64K
    RAM   (rwx) : ORIGIN = 0x20000000, LENGTH = 128K
}

SECTIONS
{
    .isr_vector :
    {
        . = ALIGN(4);
        KEEP(*(.isr_vector))
        . = ALIGN(4);
    } > FLASH

    .text :
    {
        . = ALIGN(4);
        *(.text .text.*)
        *(.rodata .rodata.*)
        . = ALIGN(4);
        _etext = .;
    } > FLASH

    _sidata = LOADADDR(.data);

    .data :
    {
        . = ALIGN(4);
        _sdata = .;
        *(.ramfunc)
        *(.data .data.*)
        . = ALIGN(4);
        _edata = .;
    } > RAM AT > FLASH

    .bss (NOLOAD) :
    {
        . = ALIGN(4);
        _sbss = .;
        *(.bss .bss.*)
        *(COMMON)
        . = ALIGN(4);
        _ebss = .;
    } > RAM

    /DISCARD/ :
    {
        *(.ARM.exidx* .ARM.extab*)
        *(.comment)
        *(.note*)
    }
}
