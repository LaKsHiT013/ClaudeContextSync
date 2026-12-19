#!/usr/bin/env python3
"""Draw the extension icon (two linked chat bubbles) as PNGs, standard library only.

    python3 tools/make_icons.py      # writes icons/icon-{16,32,48,128}.png
"""
import os
import struct
import zlib

BG = (47, 59, 89)        # slate blue
BACK = (143, 163, 200)   # light blue bubble
FRONT = (255, 255, 255)  # white bubble


def in_rrect(x, y, x0, y0, x1, y1, r):
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def in_tri(x, y, a, b, c):
    def s(p, q, r):
        return (p[0] - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (p[1] - r[1])
    p = (x, y)
    d1, d2, d3 = s(p, a, b), s(p, b, c), s(p, c, a)
    neg = d1 < 0 or d2 < 0 or d3 < 0
    pos = d1 > 0 or d2 > 0 or d3 > 0
    return not (neg and pos)


def in_circle(x, y, cx, cy, r):
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def sample(x, y):
    """Colour at a point in 0..1 space, or None for transparent. Later shapes win."""
    if not in_rrect(x, y, 0, 0, 1, 1, 0.22):
        return None
    c = BG
    if in_rrect(x, y, 0.14, 0.17, 0.66, 0.55, 0.11) or in_tri(x, y, (0.22, 0.5), (0.36, 0.5), (0.2, 0.66)):
        c = BACK
    if in_rrect(x, y, 0.34, 0.39, 0.86, 0.77, 0.11) or in_tri(x, y, (0.64, 0.72), (0.78, 0.72), (0.8, 0.88)):
        c = FRONT
        for dx in (0.47, 0.6, 0.73):
            if in_circle(x, y, dx, 0.58, 0.045):
                c = BG
    return c


def render(size, ss=4):
    rows = []
    for py in range(size):
        row = bytearray([0])  # PNG filter type 0
        for px in range(size):
            r = g = b = n = 0
            for sy in range(ss):
                for sx in range(ss):
                    col = sample((px + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size)
                    if col:
                        r += col[0]; g += col[1]; b += col[2]; n += 1
            if n:
                row += bytes([r // n, g // n, b // n, round(255 * n / (ss * ss))])
            else:
                row += bytes([0, 0, 0, 0])
        rows.append(bytes(row))
    return b''.join(rows)


def png(size, raw):
    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)
    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')


if __name__ == '__main__':
    out = os.path.join(os.path.dirname(__file__), '..', 'icons')
    os.makedirs(out, exist_ok=True)
    for size in (16, 32, 48, 128):
        path = os.path.join(out, f'icon-{size}.png')
        with open(path, 'wb') as f:
            f.write(png(size, render(size, ss=8 if size <= 32 else 4)))
        print('wrote', os.path.normpath(path))
