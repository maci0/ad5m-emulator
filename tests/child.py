"""Child processes that do not outlive the test that started them."""

import subprocess


def start(cmd: list, **options) -> subprocess.Popen:
    """Popen whose process gets SIGTERM when the thread that made it is gone.

    That holds however the test ends, SIGKILL included. SIGTERM, because QEMU
    leaves the overlay of snapshot=on in TMPDIR after SIGKILL.
    """
    return subprocess.Popen(["setpriv", "--pdeathsig", "TERM", *cmd], **options)


def stop(proc: subprocess.Popen, limit: float = 10) -> None:
    proc.terminate()
    try:
        proc.wait(limit)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(limit)
