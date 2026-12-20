"""Experimental dense-page reader. All values require review."""

from simple import *
from headings import adaptive


import argparse, sys


def dategrid(im, b):
    h, w = im.shape
    idx = np.flatnonzero(
        (b[:, 0] > 0.44 * w)
        & (b[:, 0] < 0.84 * w)
        & (b[:, 2] > 1.95 * b[:, 3])
        & (b[:, 2] < 6 * b[:, 3])
        & (b[:, 3] > 0.006 * w)
    )
    labels = ocr([contrast(crop(im, b[k])) for k in idx], "tiny")
    good = [k for k, (s, _) in zip(idx, labels) if expiry(s)]
    if len(good) < 2:
        return
    x, y, u, v, _ = b[good].T
    sc = np.clip(np.median(u) / 0.685, 0.048 * w, 0.099 * w)
    if np.ptp(y) < 0.008 * w:
        return
    ys = np.arange(0, h + w * 0.04, w * 0.04)
    slope, intercept = np.polyfit(y, x, 1)
    if abs(slope) > 0.25:
        return
    return (ys, (ys * slope + intercept)[:, None] + (layout - 2.395) * sc, 0.0)


def usable(rows):
    return sum(
        bool(r[0] and r[1] and r[4] and r[5] and abs(r[1] * r[4] - r[5]) <= 0.51)
        for r in rows
    )


def needs_retry(rows):
    return not rows or usable(rows) * 2 < len(rows)


def analyze(path):
    raw = cv2.imread(str(path), 0)
    if raw is None:
        raise ValueError("unreadable image")
    im = orient(raw)
    rot = 90 if raw.shape[1] > raw.shape[0] else 0
    if im is not raw and not np.array_equal(
        im, cv2.rotate(raw, cv2.ROTATE_90_CLOCKWISE) if rot else raw
    ):
        rot += 180
    b = detect(im)
    g = trace(im, findgrid(im))
    tab = structure(im, g, b) if g else None
    if tab is None or len(tab[0]) < 7:
        g1 = trace(im, dategrid(im, b))
        tab1 = structure(im, g1, b) if g1 else None
        if tab1 and (not tab or len(tab1[0]) > len(tab[0])):
            tab, g = tab1, g1
    if tab is not None:
        pp = cells(im, g, b, tab)
        data = collect(im, pp, b)
        rows = result(data)
        base = result(
            {
                j: {
                    k: v
                    for k, v in values.items()
                    if not k.startswith("i") and not k.endswith("lot")
                }
                for j, values in data.items()
            }
        )
        pics = [r[0][0] for r in pp]
        cc = data[0]
        kind = "ruled"
    else:
        rows, pics, cc = simple(im, b)
        kind = "price-pair"
        base = rows
    if needs_retry(rows):
        variant = adaptive(im, b)
        if variant and (not rows or usable(variant[0]) > usable(rows)):
            rows, pics, cc = variant
            kind = "headings"
        base = rows
    return json.dumps(rows, default=lambda x: x.item())
