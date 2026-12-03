#!/usr/bin/env python3
"""Draws the app icons (apps/web/public/icons) from the favicon mark in apps/site/public/favicon.svg:
a teal rounded square with a white cross. Run once (needs Pillow); the PNGs are committed.
  icon-192.png / icon-512.png : the mark on a rounded square (purpose "any")
  icon-maskable-512.png       : full-bleed teal with the cross inside the 80% safe zone (purpose "maskable")
"""
import os
from PIL import Image, ImageDraw

TEAL = (0x0F, 0x76, 0x6E, 255)
WHITE = (255, 255, 255, 255)
OUT = os.path.join(os.path.dirname(__file__), '..', 'apps', 'web', 'public', 'icons')
# The cross of favicon.svg, in its 64 x 64 box.
CROSS = [(26, 14), (38, 14), (38, 26), (50, 26), (50, 38), (38, 38), (38, 50), (26, 50), (26, 38), (14, 38), (14, 26), (26, 26)]


def draw(size, rounded, scale=1.0):
    big = size * 4
    img = Image.new('RGBA', (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if rounded:
        d.rounded_rectangle([0, 0, big - 1, big - 1], radius=big * 16 // 64, fill=TEAL)
    else:
        d.rectangle([0, 0, big, big], fill=TEAL)
    k = big / 64 * scale
    off = (big - 64 * k) / 2
    d.polygon([(off + x * k, off + y * k) for x, y in CROSS], fill=WHITE)
    return img.resize((size, size), Image.LANCZOS)


os.makedirs(OUT, exist_ok=True)
draw(192, True).save(os.path.join(OUT, 'icon-192.png'), optimize=True)
draw(512, True).save(os.path.join(OUT, 'icon-512.png'), optimize=True)
# Maskable: Android may crop to a circle; keep the mark inside the central 80%.
draw(512, False, 0.8).save(os.path.join(OUT, 'icon-maskable-512.png'), optimize=True)
