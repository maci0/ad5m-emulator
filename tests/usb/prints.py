"""Small prints with previews in the three formats the stock UI lists.

The content is our own: a two-layer 20 mm square and a drawn preview. The
layout of each format follows what firmwareExe parses (ad5m-decomp
docs/reverse-engineering/stock-ui/firmwareexe-local-print-api.md) and, for
.gx, the header of the stock test print: "xgcode 1.0\\n\\0", then
little-endian offsets of the preview (58) and the G-code, print time in
seconds, filament in mm, and an 80 by 60 BMP.

Usage: prints.py OUT_DIR
"""
import base64
import io
import struct
import sys
import zipfile
import zlib
from pathlib import Path


def picture(width, height, rgb):
    """Rows of a coloured disc on dark grey."""
    rows = []
    for y in range(height):
        row = bytearray()
        for x in range(width):
            inside = (x - width / 2) ** 2 + (y - height / 2) ** 2 < (height * 0.4) ** 2
            row += bytes(rgb if inside else (48, 48, 48))
        rows.append(bytes(row))
    return rows


def png(width, height, rgb):
    def chunk(kind, data):
        return (struct.pack(">I", len(data)) + kind + data
                + struct.pack(">I", zlib.crc32(kind + data)))
    raw = b"".join(b"\0" + r for r in picture(width, height, rgb))
    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def bmp(width, height, rgb):
    stride = (width * 3 + 3) & ~3
    data = b"".join(b"".join(r[i:i + 3][::-1] for i in range(0, len(r), 3)).ljust(stride, b"\0")
                    for r in reversed(picture(width, height, rgb)))
    return (struct.pack("<2sIHHI", b"BM", 54 + len(data), 0, 0, 54)
            + struct.pack("<IiiHHIIiiII", 40, width, height, 1, 24, 0, len(data),
                          2835, 2835, 0, 0) + data)


def thumbnail(width, height, rgb):
    text = base64.b64encode(png(width, height, rgb)).decode()
    lines = [text[i:i + 78] for i in range(0, len(text), 78)]
    return "\n".join([f"; thumbnail begin {width}x{height} {len(text)}",
                      *(f"; {line}" for line in lines), "; thumbnail end", ""])


def gcode(preview="", padding=0):
    out = ["; HEADER_BLOCK_START", "; total layer number: 2", "; HEADER_BLOCK_END",
           preview, "M140 S50", "M104 S200", "M190 S50", "M109 S200", "G28", "G90",
           "M82", "G92 E0"]
    e = 0.0
    for layer in range(2):
        out += [";LAYER_CHANGE", f";Z:{0.2 * (layer + 1):.1f}",
                f"G1 Z{0.2 * (layer + 1):.1f} F600", "G1 X-10 Y-10 F9000"]
        for x, y in ((10, -10), (10, 10), (-10, 10), (-10, -10)):
            e += 0.67
            out.append(f"G1 X{x} Y{y} E{e:.2f} F1800")
    out += ["M104 S0", "M140 S0", "; estimated printing time (normal mode) = 1m 0s",
            "; filament used [mm] = 5.36", ""]
    # Bulk for the removal test; the printer reads comments and skips them.
    out += ["; " + "-" * 77] * (padding // 80)
    return ("\n".join(out) + "\n").encode()


def gx(rgb):
    preview = bmp(80, 60, rgb)
    start = 58 + len(preview)
    head = b"xgcode 1.0\n".ljust(16, b"\0")
    head += struct.pack("<IIIIII", 58, start, start, 60, 5, 0)
    head += struct.pack("<HHHHHHHHB", 1, 200, 0, 3, 100, 50, 200, 200, 1)
    return head.ljust(58, b"\xff") + preview + gcode()


def three_mf(rgb):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?>'
                   '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                   '<Default Extension="gcode" ContentType="text/x.gcode"/>'
                   '<Default Extension="png" ContentType="image/png"/></Types>')
        z.writestr("Metadata/model_settings.config", """<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="gcode_file" value="Metadata/plate_1.gcode"/>
    <metadata key="thumbnail_file" value="Metadata/plate_1.png"/>
  </plate>
</config>
""")
        z.writestr("Metadata/plate_1.gcode", gcode(thumbnail(140, 110, rgb)))
        z.writestr("Metadata/plate_1.png", png(256, 256, rgb))
    return out.getvalue()


def prints():
    """File name to content."""
    return {
        "green.gx": gx((60, 200, 90)),
        "orange square.gcode": gcode(thumbnail(140, 110, (240, 140, 40))),
        "blue.3mf": three_mf((60, 120, 240)),
        "large.gcode": gcode(thumbnail(140, 110, (220, 60, 60)), 40 << 20),
    }


if __name__ == "__main__":
    target = Path(sys.argv[1])
    target.mkdir(exist_ok=True)
    for name, data in prints().items():
        (target / name).write_bytes(data)
