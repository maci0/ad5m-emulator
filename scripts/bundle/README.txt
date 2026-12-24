ad5m-emulator: an emulated FlashForge Adventurer 5M Pro

    ./ad5m-emulator

Open the address that it prints in a browser on this computer. Ctrl-C ends the
printer. It needs Linux on x86-64, nothing to install, and 2 GB of free space.

The first start downloads the official package of FlashForge, 69 MB, from
FlashForge or a public archive. If you have it as a file: --ota FILE. Later
starts need no network. What the printer writes to its disk is kept.

./ad5m-emulator --help lists the options, among them 5.1.9 for that firmware,
--usb for files on a USB stick, --net for the network of the printer and
--reset for the factory state. The help also names the directory with all that
is kept: up to 2 GB. Delete it to remove everything.

Keep the files of this directory together. Without qemu-system-arm beside it
the program runs QEMU in your browser.

Licences: LICENCES.txt, and ./ad5m-emulator --licences
Source code, documentation: https://github.com/maci0/ad5m-emulator
Not affiliated with FlashForge.
