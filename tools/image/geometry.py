#!/usr/bin/env python3
"""Shared eMMC geometry, GPT, and U-Boot environment helpers for AD5M Pro.

Sources:
  - ~/Projects/ad5m-decomp/docs/board-notes/partition-map.md
  - ~/Projects/ad5m-decomp/tools/build/build-stock-reserved-gpt.py
  - ~/Projects/ad5m-decomp/tools/build/build-stock-disk-image.py
"""

from __future__ import annotations

import struct
import uuid
import zlib

SECTOR_SIZE = 512
RESERVED_SECTORS = 73728  # 36 MiB = 37,748,736 B
RESERVED_SIZE = RESERVED_SECTORS * SECTOR_SIZE

LBA_MBR = 0
LBA_GPT_HEADER = 1
LBA_GPT_ENTRIES = 2
LBA_LOGICAL_OFFSET = 40960  # 20 MiB Allwinner logical offset mirror

DISK_LAST_LBA = 15269887
DISK_TOTAL_SECTORS = DISK_LAST_LBA + 1  # 15,269,888
DISK_TOTAL_SIZE = DISK_TOTAL_SECTORS * SECTOR_SIZE  # 7,818,182,656 B

FIRST_USABLE_LBA = 73728
LAST_USABLE_LBA = 15269854
LBA_BACKUP_GPT_ENTRIES = LAST_USABLE_LBA + 1  # 15,269,855
LBA_BACKUP_GPT_HEADER = DISK_LAST_LBA  # 15,269,887
BACKUP_GPT_ENTRY_SECTORS = LBA_BACKUP_GPT_HEADER - LBA_BACKUP_GPT_ENTRIES  # 32
BACKUP_GPT_SECTORS = DISK_TOTAL_SECTORS - LBA_BACKUP_GPT_ENTRIES  # 33

DISK_GUID = uuid.UUID("ab6f3888-569a-4926-9668-80941dcb40bc")
BASIC_DATA_TYPE_GUID = uuid.UUID("ebd0a0a2-b9e5-4433-87c0-68b6b72699c7")
PART_ATTR_SUNXI = 0x8000000000000000

# (name, start_lba, end_lba_inclusive, unique_guid)
PARTITIONS: tuple[tuple[str, int, int, str], ...] = (
    ("boot-resource", 73728, 142603, "a0085546-4166-744a-a353-fca9272b8e45"),
    ("env", 142604, 144651, "a0085546-4166-744a-a353-fca9272b8e46"),
    ("env-redund", 144652, 146699, "a0085546-4166-744a-a353-fca9272b8e47"),
    ("boot", 146700, 217099, "a0085546-4166-744a-a353-fca9272b8e48"),
    ("dsp0", 217100, 219147, "a0085546-4166-744a-a353-fca9272b8e49"),
    ("rootfs", 219148, 2840587, "a0085546-4166-744a-a353-fca9272b8e4a"),
    ("UDISK", 2840588, 15269854, "a0085546-4166-744a-a353-fca9272b8e4b"),
)

PARTITION_BY_NAME: dict[str, tuple[int, int, int, str]] = {
    name: (start_lba, end_lba, (end_lba - start_lba + 1) * SECTOR_SIZE, guid_str)
    for name, start_lba, end_lba, guid_str in PARTITIONS
}

# Fixed determinism parameters
SOURCE_DATE_EPOCH = 1700000000
ROOTFS_UUID = "5b5d4e2a-1111-4000-8000-000000000006"
ROOTFS_HASH_SEED = "5b5d4e2a-1111-4000-8000-000000000016"
UDISK_UUID = "5b5d4e2a-1111-4000-8000-000000000007"
UDISK_HASH_SEED = "5b5d4e2a-1111-4000-8000-000000000017"

ENV_REDUND_SLOT_SIZE = 128 * 1024  # 131,072 B: 4-byte CRC32 + 1-byte flag + data

GPT_HEADER_STRUCT = struct.Struct("<8sIIIIQQQQ16sQIII")
GPT_ENTRY_STRUCT = struct.Struct("<16s16sQQQ72s")

# Known official OTA SHA-256 digests (Adventurer5MPro).
KNOWN_OTA_SHA256: dict[str, str] = {
    "5.1.9": "f024772c23032377bc961bc4e999544cb44a7a15c654b3af354b2deb7d00890a",
    "5.2.0": "9ed6db598580073613f80dad030114e0f69c3485138f09c9aa9bfb9caf880778",
}
DEFAULT_OTA_VERSION = "5.2.0"

DEFAULT_UBOOT_ENV: tuple[str, ...] = (
    "baudrate=115200",
    "bootcmd=run boot_uImage",
    "bootdelay=0",
    "boot_uImage=fatload mmc 0:1 0x40008000 uImage; fatload mmc 0:1 0x44000000 sunxi.dtb; bootm 0x40008000 - 0x44000000",
    "console=ttyS3,115200",
    "init=/init",
    "mmc_root=/dev/mmcblk0p6",
    "loglevel=8",
    "setargs_mmc=setenv bootargs console=${console} root=${mmc_root} rootwait init=${init} loglevel=${loglevel} gpt=1",
)


def build_protective_mbr() -> bytes:
    """Build the 512-byte protective MBR for the GPT disk."""
    mbr = bytearray(SECTOR_SIZE)
    struct.pack_into(
        "<BBBBBBBBII",
        mbr,
        0x1BE,
        0x00,
        0x00,
        0x02,
        0x00,
        0xEE,
        0xFF,
        0xFF,
        0xFF,
        1,
        0xFFFFFFFF,
    )
    mbr[0x1FE] = 0x55
    mbr[0x1FF] = 0xAA
    return bytes(mbr)


def build_gpt_entries() -> bytes:
    """Build the 7 x 128-byte GPT partition entry array."""
    entries = bytearray(len(PARTITIONS) * 128)
    type_bytes = BASIC_DATA_TYPE_GUID.bytes_le
    for idx, (name, start_lba, end_lba, uniq_str) in enumerate(PARTITIONS):
        uniq_bytes = uuid.UUID(uniq_str).bytes_le
        name_field = name.encode("utf-16le").ljust(72, b"\x00")
        struct.pack_into(
            "<16s16sQQQ72s",
            entries,
            idx * 128,
            type_bytes,
            uniq_bytes,
            start_lba,
            end_lba,
            PART_ATTR_SUNXI,
            name_field,
        )
    return bytes(entries)


def build_gpt_header(
    entries_bytes: bytes,
    current_lba: int,
    backup_lba: int,
    entries_lba: int,
) -> bytes:
    """Build a 512-byte GPT header with valid CRCs."""
    entries_crc = zlib.crc32(entries_bytes) & 0xFFFFFFFF
    hdr = bytearray(SECTOR_SIZE)
    struct.pack_into(
        "<8sIIIIQQQQ16sQIII",
        hdr,
        0,
        b"EFI PART",
        0x00010000,
        92,
        0,
        1,  # reserved1 (Allwinner sunxi_gpt convention)
        current_lba,
        backup_lba,
        FIRST_USABLE_LBA,
        LAST_USABLE_LBA,
        DISK_GUID.bytes_le,
        entries_lba,
        len(PARTITIONS),
        128,
        entries_crc,
    )
    hdr_crc = zlib.crc32(hdr[:92]) & 0xFFFFFFFF
    struct.pack_into("<I", hdr, 16, hdr_crc)
    return bytes(hdr)


def build_primary_gpt() -> bytes:
    """Return protective MBR + primary GPT header + entry array."""
    entries = build_gpt_entries()
    hdr = build_gpt_header(entries, LBA_GPT_HEADER, LBA_BACKUP_GPT_HEADER, LBA_GPT_ENTRIES)
    return build_protective_mbr() + hdr + entries


def build_backup_gpt() -> bytes:
    """Return the 33-sector backup GPT (32 entry sectors + 1 header sector)."""
    entries = build_gpt_entries()
    entry_block = entries.ljust(BACKUP_GPT_ENTRY_SECTORS * SECTOR_SIZE, b"\x00")
    hdr = build_gpt_header(entries, LBA_BACKUP_GPT_HEADER, LBA_GPT_HEADER, LBA_BACKUP_GPT_ENTRIES)
    return entry_block + hdr


def build_uboot_env(
    entries: tuple[str, ...] = DEFAULT_UBOOT_ENV,
    flag: int = 1,
    part_size: int = 1048576,
) -> bytes:
    """Build a redundant U-Boot env partition image (128 KiB slot + zero pad)."""
    body = b"\x00".join(e.encode("ascii") for e in entries) + b"\x00\x00"
    data_len = ENV_REDUND_SLOT_SIZE - 5
    if len(body) > data_len:
        raise ValueError(f"U-Boot env ({len(body)} B) exceeds slot capacity ({data_len} B)")
    data = body.ljust(data_len, b"\x00")
    crc = zlib.crc32(data) & 0xFFFFFFFF
    slot = struct.pack("<IB", crc, flag) + data
    return slot.ljust(part_size, b"\x00")
