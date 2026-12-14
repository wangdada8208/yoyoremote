#!/usr/bin/env python3
"""Generate ORIGINAL YoYoRemote launcher icons (no third-party art).

Draws a simple geometric mark with the Python standard library only
(zlib/struct PNG writer): a rounded-rectangle "screen" outline in cyan on the
YoYoRemote navy (#0b0f19), a white play triangle, and a small signal dot/arc.
Outputs legacy mipmap PNGs plus Android 8+ adaptive-icon XML + foreground.

Usage:
  python3 gen-launcher-icon.py [res_dir]
Default res_dir: ../android/app/src/main/res  (relative to this script)

Design is intentionally original: two nested rounded rectangles forming a
screen/remote glyph, painted pixel-by-pixel from the functions below.
"""
import struct
import sys
import zlib
from pathlib import Path

BG = (11, 15, 25, 255)        # #0b0f19 YoYoRemote navy
CYAN = (34, 211, 238, 255)    # #22d3ee accent
WHITE = (248, 250, 252, 255)  # #f8fafc
AMBER = (251, 191, 36, 255)   # #fbbf24 signal dot


def png_bytes(width, height, pixels):
    """pixels: list of rows, each row a list of (r,g,b,a) tuples."""
    raw = bytearray()
    for row in pixels:
        raw.append(0)  # filter: none
        for r, g, b, a in row:
            raw += bytes((r, g, b, a))

    def chunk(tag, data):
        out = struct.pack(">I", len(data)) + tag + data
        out += struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        return out

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)  # RGBA8
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
            + chunk(b"IEND", b""))


def in_rounded_rect(x, y, x0, y0, x1, y1, rad):
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    cx = min(max(x, x0 + rad), x1 - rad)
    cy = min(max(y, y0 + rad), y1 - rad)
    # inside straight bands, or inside the corner circle
    if (x0 + rad <= x <= x1 - rad) or (y0 + rad <= y <= y1 - rad):
        return y0 <= y <= y1 and x0 <= x <= x1
    return (x - cx) ** 2 + (y - cy) ** 2 <= rad * rad


def in_triangle(x, y, ax, ay, bx, by, cx, cy):
    def sign(px, py, qx, qy, rx, ry):
        return (px - rx) * (qy - ry) - (qx - rx) * (py - ry)
    d1 = sign(x, y, ax, ay, bx, by)
    d2 = sign(x, y, bx, by, cx, cy)
    d3 = sign(x, y, cx, cy, ax, ay)
    neg = (d1 < 0) or (d2 < 0) or (d3 < 0)
    pos = (d1 > 0) or (d2 > 0) or (d3 > 0)
    return not (neg and pos)


def render(size, foreground_only=False):
    """Draw the mark scaled to `size` px. Foreground art uses full canvas
    (adaptive icons mask to the safe zone); legacy icons get the navy bg."""
    s = float(size)
    if foreground_only:
        # Adaptive foreground: art inside central 66% safe zone.
        ox0, oy0, ox1, oy1 = 0.17 * s, 0.17 * s, 0.83 * s, 0.83 * s
    else:
        ox0, oy0, ox1, oy1 = 0.12 * s, 0.12 * s, 0.88 * s, 0.88 * s
    stroke = max(2.0, 0.045 * s)
    pad = 0.02 * s
    rows = []
    for yi in range(size):
        y = yi + 0.5
        row = []
        for xi in range(size):
            x = xi + 0.5
            color = (0, 0, 0, 0) if foreground_only else BG
            outer = in_rounded_rect(x, y, ox0, oy0, ox1, oy1, 0.16 * s)
            inner = in_rounded_rect(x, y, ox0 + stroke + pad, oy0 + stroke + pad,
                                    ox1 - stroke - pad, oy1 - stroke - pad, 0.12 * s)
            if outer and not inner:
                color = CYAN
            # Play triangle (white), centred slightly left.
            if in_triangle(x, y, 0.34 * s, 0.32 * s, 0.34 * s, 0.68 * s, 0.70 * s, 0.50 * s):
                # scale triangle with the art box when foreground_only
                if foreground_only and not (ox0 <= x <= ox1 and oy0 <= y <= oy1):
                    pass
                else:
                    color = WHITE
            # Signal dot (amber) top-right of the screen glyph.
            dx, dy = x - 0.76 * s, y - 0.26 * s
            if dx * dx + dy * dy <= (0.045 * s) ** 2:
                if not foreground_only or (ox0 <= x <= ox1 and oy0 <= y <= oy1):
                    color = AMBER if outer is False else WHITE
                    if outer:
                        color = AMBER
            row.append(color)
        rows.append(row)
    return png_bytes(size, size, rows)


ADAPTIVE_XML = """<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background"/>
    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>
</adaptive-icon>
"""

VALUES_XML = """<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">#0b0f19</color>
</resources>
"""


def main():
    here = Path(__file__).resolve().parent
    if len(sys.argv) > 1:
        res = Path(sys.argv[1])
    else:
        res = here.parent / "android" / "app" / "src" / "main" / "res"
    legacy = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}
    # Adaptive-icon foregrounds are 2.25x the legacy sizes (108..432px);
    # emit them at every density so no template-default art survives.
    foreground = {"mdpi": 108, "hdpi": 162, "xhdpi": 216, "xxhdpi": 324, "xxxhdpi": 432}
    for density, size in legacy.items():
        d = res / f"mipmap-{density}"
        d.mkdir(parents=True, exist_ok=True)
        (d / "ic_launcher.png").write_bytes(render(size))
        (d / "ic_launcher_round.png").write_bytes(render(size))
        (d / "ic_launcher_foreground.png").write_bytes(render(foreground[density], foreground_only=True))
        print(f"wrote {d}/ic_launcher.png ({size}x{size}) + foreground ({foreground[density]}x{foreground[density]})")
    anydpi = res / "mipmap-anydpi-v26"
    anydpi.mkdir(parents=True, exist_ok=True)
    (anydpi / "ic_launcher.xml").write_text(ADAPTIVE_XML)
    (anydpi / "ic_launcher_round.xml").write_text(ADAPTIVE_XML)
    print(f"wrote {anydpi}/ic_launcher.xml + ic_launcher_round.xml")
    values = res / "values"
    values.mkdir(parents=True, exist_ok=True)
    (values / "ic_launcher_background.xml").write_text(VALUES_XML)
    print(f"wrote {values}/ic_launcher_background.xml")


if __name__ == "__main__":
    main()
