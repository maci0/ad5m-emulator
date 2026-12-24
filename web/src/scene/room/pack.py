#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy==2.4.0", "pillow==12.1.0"]
# ///
"""Makes the pictures of the room from the two originals of Poly Haven (CC0).

    uv run web/src/scene/room/pack.py DIR

DIR holds brown_photostudio_02_4k.hdr and silver_oak_veneer_01_diff_2k.jpg.
Addresses and hashes are below; the script does not load them itself.
The photograph is put slightly out of focus, as a camera focused on the
machine would show it. Values are the root (2.2) of light, 1 for PEAK.
SPDX-License-Identifier: GPL-2.0-or-later
"""

import hashlib
import sys
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).parent
# https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/4k/brown_photostudio_02_4k.hdr
PHOTO = ("brown_photostudio_02_4k.hdr", "368251c254a47dc7aaf532a515c0bd9ad3708ce5a3c5bb520b1628bcb9a37bc0")
# https://polyhaven.com/a/silver_oak_veneer_01, map "Diffuse", 2K, JPG
WOOD = ("silver_oak_veneer_01_diff_2k.jpg", "a43f1836239a8f4e0d757c8172be43a22c79875cf2d26896d4645f4383f4087b")
# As in room.ts.
PEAK = 2.0
# Of the blur, pixels of the original. Its width is 4096.
SIGMA = 5.0


def original(folder: Path, name: str, sha256: str) -> bytes:
    data = (folder / name).read_bytes()
    if hashlib.sha256(data).hexdigest() != sha256:
        raise SystemExit(f"{name} is not the file this was written for")
    return data


def read_hdr(data: bytes) -> np.ndarray:
    """Radiance RGBE with run lengths, to linear light."""
    head, _, rest = data.partition(b"\n\n")
    if not head.startswith(b"#?RADIANCE"):
        raise ValueError("not a Radiance picture")
    size, _, body = rest.partition(b"\n")
    _, h, _, w = size.split()
    height, width = int(h), int(w)
    out = np.zeros((height, 4, width), np.uint8)
    at = 0
    for y in range(height):
        if body[at : at + 2] != b"\x02\x02" or int.from_bytes(body[at + 2 : at + 4]) != width:
            raise ValueError(f"row {y} is not packed as expected")
        at += 4
        for c in range(4):
            x = 0
            while x < width:
                n = body[at]
                if n > 128:
                    out[y, c, x : x + n - 128] = body[at + 1]
                    x, at = x + n - 128, at + 2
                else:
                    out[y, c, x : x + n] = np.frombuffer(body, np.uint8, n, at + 1)
                    x, at = x + n, at + 1 + n
    rgbe = out.transpose(0, 2, 1).astype(np.float32)
    return rgbe[..., :3] * np.exp2(rgbe[..., 3:] - 136)


def blurred(a: np.ndarray, sigma: float, across: bool) -> np.ndarray:
    """Round about the vertical; at the poles the edge is mirrored."""
    n = int(np.ceil(3 * sigma))
    k = np.exp(-0.5 * (np.arange(-n, n + 1) / sigma) ** 2)
    k /= k.sum()
    p = np.concatenate([a[:, -n:], a, a[:, :n]], 1) if across else np.concatenate([a[n:0:-1], a, a[-2 : -n - 2 : -1]], 0)
    out = np.zeros_like(a)
    for i, share in enumerate(k):
        out += np.float32(share) * (p[:, i : i + a.shape[1]] if across else p[i : i + a.shape[0]])
    return out


def sized(a: np.ndarray, width: int) -> np.ndarray:
    return np.stack([np.asarray(Image.fromarray(a[..., c]).resize((width, width // 2), Image.Resampling.LANCZOS)) for c in range(3)], -1)


def picture(light: np.ndarray) -> Image.Image:
    return Image.fromarray((np.clip(light / PEAK, 0, 1) ** (1 / 2.2) * 255 + 0.5).astype(np.uint8))


def main() -> None:
    folder = Path(sys.argv[1])
    # Lamps and sky stop at twice what the picture holds: more would spread over the frames of the window.
    photo = np.minimum(read_hdr(original(folder, *PHOTO)), 2 * PEAK)
    down = blurred(photo, SIGMA, across=False)
    # A row near a pole is short: more pixels across for the same angle.
    latitude = np.sin((np.arange(len(photo)) + 0.5) / len(photo) * np.pi)
    wide = np.clip((1 / np.maximum(latitude, 0.2) - 1) / 2, 0, 1)[:, None, None].astype(np.float32)
    soft = blurred(down, SIGMA, across=True) * (1 - wide) + blurred(down, 3 * SIGMA, across=True) * wide
    picture(sized(soft, 3072)).save(HERE / "brown-photostudio-02.webp", quality=95, method=6)
    picture(sized(photo, 128)).save(HERE / "first.webp", quality=80, method=6)
    original(folder, *WOOD)
    Image.open(folder / WOOD[0]).save(HERE / "silver-oak-veneer-01.webp", quality=70, method=6)


if __name__ == "__main__":
    main()
