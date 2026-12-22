"""Connect klippy's API socket to the console. guest_motion.py runs it in the
guest: one JSON object per line in, and out behind the mark @K."""
import os
import select
import socket

s = socket.socket(socket.AF_UNIX)
s.connect("/tmp/uds")
os.write(1, b"\n@K up\n")
typed = answer = b""
while True:
    for f in select.select([0, s], [], [])[0]:
        if f is s:
            answer += s.recv(65536)
            *whole, answer = answer.split(b"\x03")
            for line in whole:
                os.write(1, b"\n@K " + line + b"\n")
        else:
            typed += os.read(0, 4096)
            *whole, typed = typed.split(b"\n")
            for line in whole:
                s.sendall(line + b"\x03")
