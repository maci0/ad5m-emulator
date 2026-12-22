"""Runs in the guest: capture from /dev/video0 as firmwareExe does.

Usage: guest_capture.py COUNT [FPS [US]]

MJPG 640x480, two mapped buffers, select() with a 1 s timeout. Prints "on",
then for each picture its kernel time stamp, length and MD5 sum, and "off".
With US the stream ends that many microseconds after the stamp of the last one.
"""
import fcntl
import hashlib
import mmap
import os
import select
import struct
import sys
import time

# struct v4l2_buffer, 32-bit, as 17 words
INDEX, USED, SEC, USEC, OFFSET, LENGTH = 0, 2, 5, 6, 13, 14


def buffer(request, index=0):
    b = bytearray(struct.pack("<17I", index, 1, *[0] * 10, 1, *[0] * 4))
    fcntl.ioctl(fd, request, b)
    return struct.unpack("<17I", b)


count = int(sys.argv[1])
fps = int(sys.argv[2]) if len(sys.argv) > 2 else 15
stop = int(sys.argv[3]) / 1e6 if len(sys.argv) > 3 else 0
fd = os.open("/dev/video0", os.O_RDWR | os.O_NONBLOCK)
fmt = bytearray(struct.pack("<IIIII", 1, 640, 480, 0x47504a4d, 4).ljust(204, b"\0"))
fcntl.ioctl(fd, 0xc0cc5605, fmt)    # VIDIOC_S_FMT
assert struct.unpack_from("<III", fmt, 4) == (640, 480, 0x47504a4d), "format"
parm = bytearray(struct.pack("<IIIII", 1, 0, 0, 1, fps).ljust(204, b"\0"))
fcntl.ioctl(fd, 0xc0cc5616, parm)   # VIDIOC_S_PARM
fcntl.ioctl(fd, 0xc0145608, bytearray(struct.pack("<IIIII", 2, 1, 1, 0, 0)))
maps = []
for i in range(2):
    b = buffer(0xc0445609, i)       # VIDIOC_QUERYBUF
    maps.append(mmap.mmap(fd, b[LENGTH], mmap.MAP_SHARED, mmap.PROT_READ,
                          offset=b[OFFSET]))
    buffer(0xc044560f, i)           # VIDIOC_QBUF
kind = struct.pack("<I", 1)
fcntl.ioctl(fd, 0x40045612, kind)   # VIDIOC_STREAMON
print("on", flush=True)
while count:
    if not select.select([fd], [], [], 1)[0]:
        continue
    b = buffer(0xc0445611)          # VIDIOC_DQBUF
    md5 = hashlib.md5(maps[b[INDEX]][:b[USED]]).hexdigest()
    print(f"{b[SEC]}.{b[USEC]:06d} {b[USED]} {md5}", flush=True)
    buffer(0xc044560f, b[INDEX])
    count -= 1
    end = b[SEC] + b[USEC] / 1e6 + stop
while time.monotonic() < end:
    pass
fcntl.ioctl(fd, 0x40045613, kind)   # VIDIOC_STREAMOFF
print("off", flush=True)
