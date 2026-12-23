#!/bin/sh
# firmwareExe runs this script, then connects to the API socket /tmp/uds and
# the G-code terminal /tmp/printer. It shows and exports printer.log. The
# script returns at once, because add-ons run it from their own boot scripts.
export LD_LIBRARY_PATH=/opt/Python-3.7.11/lib:/opt/libffi-3.4.4/lib:/opt/openssl-1.0.2d/lib
# ffstartup.cfg preloads tslib into every child process.
unset LD_PRELOAD
mkdir -p /data/logFiles
/opt/Python-3.7.11/bin/python3.7 /opt/klipper/klippy/klippy.py \
    /opt/config/printer.cfg -a /tmp/uds -l /data/logFiles/printer.log &
