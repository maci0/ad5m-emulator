"""Child processes that do not outlive the test that started them."""

import os
import signal
import subprocess
import sys

GRACE = 10.0  # Seconds between SIGTERM and SIGKILL when the test is gone.

guards: dict[int, subprocess.Popen] = {}  # By the pid of what they watch.


def start(cmd: list, **options) -> subprocess.Popen:
    """Popen whose process gets SIGTERM when the thread that made it is gone.

    That holds however the test ends, SIGKILL included. SIGTERM, because QEMU
    leaves the overlay of snapshot=on in TMPDIR after SIGKILL. QEMU acts on it
    in its main loop only, which a long clock_step holds up for hours, so a
    guard sends SIGKILL if the process is still there GRACE seconds later.
    """
    proc = subprocess.Popen(["setpriv", "--pdeathsig", "TERM", *cmd], **options)
    fd = os.pidfd_open(proc.pid)
    try:
        for pid in [p for p, g in list(guards.items()) if g.poll() is not None]:
            reap(pid)
        # stdin is never written to: it ends when this process does.
        guards[proc.pid] = subprocess.Popen(
            [sys.executable, "-I", "-S", __file__, str(fd), str(GRACE)],
            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, pass_fds=[fd], start_new_session=True)
    except BaseException:
        proc.kill()
        proc.wait()
        raise
    finally:
        os.close(fd)
    return proc


def stop(proc: subprocess.Popen, limit: float = 10) -> None:
    proc.terminate()
    try:
        proc.wait(limit)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(limit)
    reap(proc.pid)


def reap(pid: int) -> None:
    """Take leave of the guard of a process that has ended."""
    if watch := guards.pop(pid, None):
        watch.stdin.close()
        watch.wait(GRACE + 5)


def guard(fd: int, grace: float) -> None:
    """Wait for the process of the pidfd, or for the end of stdin."""
    import select

    if fd in select.select([0, fd], [], [])[0]:
        return
    if not select.select([fd], [], [], grace)[0]:
        signal.pidfd_send_signal(fd, signal.SIGKILL)


if __name__ == "__main__":
    guard(int(sys.argv[1]), float(sys.argv[2]))
