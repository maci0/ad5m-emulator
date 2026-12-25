#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright 2026 Marcel W. Wysocki
#
# Commands of the base system in the forms that Forge-X 1.4.2 and the stock
# scripts use. Run by commands.test.ts inside the machine, as root.
#
# usage: commands.sh STICK_PARTITION FSTYPE
#
# The name of a check is the script that has the command. A line per failed
# check, then "N checks, M failed". The disk STICK_PARTITION belongs to is
# overwritten at the end.

part=$1
fstype=$2
disk=${part%[0-9]}
count=0
failed=0
export TZ=UTC0

# check NAME REGEX COMMAND: COMMAND succeeds and its output matches.
check() {
    local got status
    got=$(bash -c "$3" 2>&1 < /dev/null)
    status=$?
    count=$((count + 1))
    if [ "$status" -ne 0 ] || ! [[ $got =~ $2 ]]; then
        failed=$((failed + 1))
        printf 'FAIL %s: status %s, %s\n     %s\n' "$1" "$status" "${got:0:200}" "$3"
    fi
}

d=/tmp/commands
mkdir -p $d/a $d/b $d/m && cd $d || exit 1
export d part disk
printf 'one\ntwo\nthree\n' > a/f
ln -s f a/link
touch -d 202001010101.01 a/old

# What the USB file browser reads.
check usb_storage.sh "^$fstype\$" "lsblk -dnro FSTYPE $part"
check usb_storage.sh "/usb" "readlink -f /sys/block/${disk#/dev/}"
check usb_storage.sh '^30 x' "printf '4 a\n30 x\n5 b\n' | sort -k1,1nr | head -n 1"
check usb_storage.sh '' "udevadm settle --timeout=2 || true; command -v udevadm"

# Databases, read at every start.
check migrate_db.sh '^1$' "printf 'CREATE TABLE namespace_store(a);\nINSERT INTO namespace_store VALUES(1);\n' > db.sql; sqlite3 -bail db < db.sql && sqlite3 db 'SELECT 1 FROM namespace_store LIMIT 1;'"
check migrate_db.sh '^a\[1\]$' "printf 'SELECT printf(\"%%s[%%i]\", \"a\", 1);\n' > text.sql; sqlite3 -bail db < text.sql"
check migrate_db.sh '^stopped$' "printf 'BEGIN;\nbad;\n' > bad.sql; sqlite3 -bail db < bad.sql 2> /dev/null || echo stopped"

# Mounts.
check common.sh '^0$' "mount -t proc /proc m && umount -lf m; echo \$?"
check common.sh 'pts' "mkdir -p /dev/pts && mount -t devpts devpts /dev/pts && mount --rbind /dev m && ls m && umount -lf m && umount /dev/pts"
check zusb_mount.sh '^f' "mount -o bind a m && ls m/f | sed 's,.*/,,' && umount -l m"
check init-main.sh "$d/m " "mount --bind a m && mount | grep ' $d/m ' && awk -v t=$d/m '\$2 == t { print \$1; exit }' /proc/mounts && umount m"
check boot.sh 'config' "mount -t configfs none /sys/kernel/config -o rw,relatime; mount | grep configfs; umount /sys/kernel/config"
check boot.sh 'debugfs' "mount -t debugfs none /sys/kernel/debug -o rw,relatime; mount | grep debugfs; umount /sys/kernel/debug"
check usb_storage.sh '^ro .*rw$' "mount -t vfat -o ro,noatime,codepage=437,iocharset=utf8 $part m && a=\$(awk -v p=$part '\$1 == p { print \$4 }' /proc/mounts) && mount -o remount,rw,noatime $part m && b=\$(awk -v p=$part '\$1 == p { print \$4 }' /proc/mounts); umount m; echo \${a%%,*} \${b%%,*}"
check flashforge_init.sh '^0$' "mount -t vfat -o,codepage=936,iocharset=utf8 $part m && umount m; echo \$?"
check recovery.py 'clean' "/sbin/fsck -n /dev/mmcblk0p7"
check init_boot_flag.sh "^$d/a/f" "compgen -G '$d/a/f*'"

# Processes.
check S98camera 'gone$' "start-stop-daemon -Sbm -p p.pid --exec /bin/sleep -- 60 && sleep 1 && kill -0 \$(cat p.pid) && start-stop-daemon -K -p p.pid && sleep 1; kill -0 \$(cat p.pid) 2> /dev/null || echo gone"
check S98camera 'gone$' "start-stop-daemon -Sbm -p k.pid --exec /bin/sleep -- 60 && sleep 1 && start-stop-daemon -K -s KILL -p k.pid && sleep 1; kill -0 \$(cat k.pid) 2> /dev/null || echo gone"
check zdisplay.sh '^same$' "sleep 61 & p=\$!; sleep 1; [ \"\$(ps | grep '[s]leep 61\$' | awk '{print \$1}')\" = \$p ] && pidof sleep | grep -qw \$p && echo same; killall sleep"
check uninstall.sh "$d/a/f" "sleep 5 < a/f & sleep 1; lsof | grep '$d/a/f'; killall -9 sleep"
check install-image.sh '^x$' "nohup echo x 2> /dev/null"
check zfs.sh '^16$' "env -i A=1 nice -n 16 /bin/nice"
check zmem.sh 'Mem: +[0-9]+' "free -m"
check overclocking_tests.py 'Linux version|\[' "dmesg | head -n 3; echo '['"

# Numbers and text.
check init_swap.sh '^[0-9]+$' "df -Pk $d | awk 'NR == 2 { print \$4 }'"
check init_swap.sh '^8 13$' "dd if=/dev/zero of=s bs=4 count=2 conv=fsync 2> /dev/null; a=\$(wc -c < s); dd if=/dev/zero of=s bs=1 count=5 seek=8 conv=notrunc,fsync 2> /dev/null; echo \$a \$(ls -l s | awk '{print \$5}')"
check init_swap.sh '^65536$' "fallocate -l 65536 s2 && ls -l s2 | awk '{print \$5}'"
check init_swap.sh '^off$' "f=/data/.commands-swap; mount /dev/mmcblk0p7 /data && fallocate -l 1048576 \$f && chmod 600 \$f && busybox mkswap \$f > /dev/null && busybox swapon \$f && grep -q commands-swap /proc/swaps && busybox swapoff \$f && echo off; rm -f \$f; umount /data"
# A range, as the whole partition takes minutes on the emulated eMMC.
check S55boot '[0-9]' "mount /dev/mmcblk0p7 /data; fstrim -v -l 4194304 /data; umount /data"
check boot_mcu.sh '^4142430a$' "printf 'ABC\n' > x; dd if=x bs=32 count=1 status=none | xxd -p | tr -d '\n'"
check boot_mcu.sh '^$' "stty -F /dev/ttyS5 230400 raw && stty -F /dev/ttyS5 -brkint -icrnl -imaxbel -opost -onlcr -isig && stty -F /dev/ttyS5 -icanon -iexten -echo -echoe -echok -echoctl -echoke"
check init-main.sh '^2025$' "date 2025.01.01-00:00:00 > /dev/null; date +%Y"
check recovery.sh '^2026-09-01 00' "date -u -s '2026-09-01 00:00:00' > /dev/null; date '+%Y-%m-%d %H:%M:%S'"
check install-image.sh '^6f6e650a7477$' "od -An -tx1 -N6 a/f | tr -d ' \n'"
check S99root '^/bin/x$' "printf '/bin/sh\0/bin/x\0' | tr '\0' '\n' | grep -Fx /bin/x"
check zusb.sh '^a_b.c-1$' "printf 'a_b.c-1 /+' | tr -cd '[:alnum:]_.-'"
check zusb.sh '^[0-9]+ 14$' "cksum < a/f"
check motd.sh '^red$' "printf '\033[31mred\033[0m\n' | sed \$'s/\x1b\\\\[[0-9;]*m//g'"
check init-main.sh '^one.127.0.0.1 q.two' "cp a/f h && sed -i '2 i\\127.0.0.1 q' h && cat h"
check zconf.sh '^k = 5$' "echo 'k = 3' > c; sed -i -E 's|^(k\s*=\s*).*|\15|' c; cat c"
check zconf.sh '^3$' "echo 'k = 3' > c; sed -n -E 's/^k\s*=\s*(.*)/\1/p' c"
check zshaper.sh '^1$' "printf '1\n2\n3\n' | head -n -2"
check zcheck.sh '^ b c$' "echo a b c | awk '{\$1=\"\";\$0}sub(FS,\"\")' | sed 's/^/ /'"
check install-image.sh '^5$' "printf 'totals\t1\t1\t9\t5\n' | awk -F '\t' '\$1 == \"totals\" { print \$5; found = 1 } END { exit !found }'"
check zeth0_mac.sh '^y$' "echo 00:11:22:aa:BB:cc | grep -Eq '^[[:xdigit:]]{2}(:[[:xdigit:]]{2}){5}\$' && echo y"

# Files.
check S00init '^f$' "ls -1t a | head -n 5 | grep -x f"
check run.sh '^link$|^f$' "ls -1t a | head -n 1"
check zusb_mount.sh '^$' "ls -A b"
check zclear.sh 'left f$' "mkdir -p t/.mod t/x && touch t/.mod/f t/x/g && find t/ -type f -not -regex 't/\.mod/.*' -exec rm {} \; && find t/ -type d -not -regex 't/\.mod.*' -not -path 't/' -exec rm -r {} \; ; echo left \$(ls t/.mod) \$(ls t)"
check restart_klipper.sh '^0$' "touch r1.cfg r2.cfg; find $d -name 'r*.cfg' -maxdepth 1 -type f -exec rm -f {} +; ls | grep -c '^r.\.cfg' || true"
check zshaper.sh 'a/old' "find a -name 'old' -mtime +7 -maxdepth 1 -type f"
check zshaper.sh '^$' "touch q1 q2; ls q1 q2 | xargs -r -I{} -- rm {}; ls | grep '^q' || true"
check uninstall.sh '^-x.-y$' "printf 'x\ny\n' | xargs -n1 -I {} echo '-{}'"
check zshaper.sh '^three' "cp -u a/f b/ && cp -p a/old b/ && tail -n 1 b/f"
check zcheck.sh 'md5sum.list' "(cd a && md5sum f) > md5sum.list; printf '%s\n' a/link md5sum.list > l; tar -chf t.tar -T l && tar -xf t.tar -C b/ md5sum.list && gzip -c t.tar > z.gz && gzip -d z.gz && ls -l b/md5sum.list z"
check flashforge_init.sh '^good$' "(cd a && md5sum -s -c ../md5sum.list && grep f ../md5sum.list | md5sum -c - > /dev/null) && echo good"
check install-image.sh '^a/f$' "tar -cf - a/f | xz > t.txz 2> /dev/null; tar -cf t2.tar a/f; tar -tf - < t2.tar"
check S00init '^failed|.' "head -c 6 /opt/config/mod/skip.img.xz 2> /dev/null; echo ."
check zreset_config.sh '/\.r\.......$' "mktemp -d $d/.r.XXXXXX"
check S00init '^same$' "cmp -s a/f b/f && echo same"
check zbackup.sh 'a/f' "du -h a/f"
check init_boot_flag.sh '^3$' "seq 3 | wc -l | awk '{ print \$1 }'"

# shellcheck disable=SC2089 # program text, expanded by the shell of check
listen='import socket, time; s = socket.socket(); s.bind(("", 8099)); s.listen(1); time.sleep(20)'
# shellcheck disable=SC2090
export listen
check zchanges.sh 'LISTEN.*:8099 ' "python3 -c \"\$listen\" & for _ in 1 2 3 4 5 6 7 8 9; do ss -tuln | grep ':8099 ' && break; sleep 1; done; kill \$!"

# Network, without a network.
check flashforge_api.py 'inet 127\.0\.0\.1' "ip link set lo up; ip addr show lo"
check ztheme_editor.sh '^10\.9\.9\.9$' "ip addr add 10.9.9.9/24 dev lo; ip addr | awk '/inet / && (\$NF == \"lo\") { sub(\"/.*\", \"\", \$2); print \$2 }' | tail -n 1"
check netd '^$' "ip route flush dev lo; ip addr flush dev lo; ip link set lo down"

# Preparing a stick, last because it erases the disk.
prepare() {
    dd if=/dev/zero of="$disk" bs=1048576 count=1 conv=fsync > /dev/null 2>&1
    printf '%b' "$1" | busybox fdisk "$disk" > /dev/null 2>&1
    for _ in 1 2 3 4 5 6 7 8 9 10; do [ -b "$part" ] && break; sleep 1; done
}
prepare 'o\nn\np\n1\n\n\nt\nc\nw\n'
check zusb.sh '^vfat$' "busybox mkdosfs -n FORGEX $part > /dev/null; sync; lsblk -dnro FSTYPE $part"
prepare 'o\nn\np\n1\n\n\nw\n'
check zusb.sh '^ext2$' "busybox mke2fs -F -m 0 -L FORGE_X $part > /dev/null; sync; lsblk -dnro FSTYPE $part"

cd / && rm -rf $d
echo "$count checks, $failed failed"
