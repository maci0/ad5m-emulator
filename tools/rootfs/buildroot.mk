# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright 2026 Marcel W. Wysocki
#
# Read by Buildroot before its packages (BR2_PACKAGE_OVERRIDE_FILE). Limits
# four packages to the one program that is needed of each.

# Buildroot offers lsblk only in a set with 40 other programs, which would
# replace BusyBox applets, and with udev. With udev it reports the file system
# type that udev stored, and udev stores none here. Without, it reads the disk.
override UTIL_LINUX_CONF_OPTS = --disable-all-programs --enable-lsblk \
	--enable-libblkid --enable-libuuid --enable-libmount \
	--enable-libsmartcols --enable-fs-paths-default=/sbin:/usr/sbin \
	--disable-asciidoc --disable-poman --disable-makeinstall-chown \
	--disable-rpath --disable-year2038 --disable-pylibmount \
	--without-udev --without-systemd --with-systemdsystemunitdir=no \
	--without-ncurses --without-ncursesw --without-readline --without-python \
	--without-selinux --without-audit --without-libmagic

# No other program uses its library.
SQLITE_CONF_OPTS += --disable-shared

# The program accepts "text" as a string, as the library does by default and
# the program did before 3.41. Forge-X's migrations write strings that way.
define SQLITE_QUOTED_STRINGS
	grep -q -- '-DSQLITE_DQS=0$$' $(@D)/autosetup/sqlite-config.tcl
	$(SED) 's/-DSQLITE_DQS=0$$/-DSQLITE_DQS=3/' $(@D)/autosetup/sqlite-config.tcl
endef
SQLITE_POST_PATCH_HOOKS += SQLITE_QUOTED_STRINGS

# ss only: ip and tc would replace BusyBox applets.
override define IPROUTE2_INSTALL_TARGET_CMDS
	$(INSTALL) -D -m 0755 $(@D)/misc/ss $(TARGET_DIR)/sbin/ss
endef

# fw_printenv only: the other tools need a newer compiler and are not installed.
override define UBOOT_TOOLS_BUILD_CMDS
	$(TARGET_MAKE_ENV) $(BR2_MAKE) -C $(@D) $(UBOOT_TOOLS_MAKE_OPTS) \
		envtools no-dot-config-targets=envtools
endef
