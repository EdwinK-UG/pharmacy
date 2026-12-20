from voting import *


def simple(im, b):
    h, w = im.shape
    idx = np.flatnonzero(
        (b[:, 0] > 0.40 * w)
        & (b[:, 2] > 0.014 * w)
        & (b[:, 3] > 0.006 * w)
        & (b[:, 1] > h * 0.15)
        & (abs(b[:, 4]) < 0.17)
    )
    reads = ocr([contrast(crop(im, b[i], 0.04, 1.05)) for i in idx], "tiny")
    prices = [
        (i, money(s))
        for i, (s, _) in zip(idx, reads)
        if money(s) and b[i, 0] > 0.48 * w
    ]
    pairs = []
    for i, t in prices:
        x, y, _, a, slope = b[i]
        if x < 0.70 * w:
            continue
        ops = []
        for j, r in prices:
            dx = x - b[j, 0]
            dy = y - b[j, 1]
            if (
                0.055 * w < dx < 0.31 * w
                and abs(dy - slope * dx) < 1.25 * a
                and r <= t + 0.5
            ):
                score = (
                    abs(dy - slope * dx) / a
                    + 0.3 * abs(dx / w - 0.15)
                    + min(1, abs(t / r - round(t / r)) * 5)
                )
                ops.append((score, j, r))
        if not ops:
            continue
        d, j, r = min(ops)
        pairs.append((i, j, t, r))
    if not pairs:
        return [], [], []
    out = []
    imgs = []
    used = set()
    for i, j, t, r in pairs:
        x, y, _, a, _ = b[i]
        x1, y1 = b[j, :2]
        slope = (y - y1) / (x - x1)
        if abs(slope) > 0.13:
            continue
        near = [
            k
            for k in range(len(b))
            if b[k, 0] < x1 - 0.047 * w
            and 0.4 * a < b[k, 3] < 1.8 * a
            and abs(b[k, 1] - y1 - slope * (b[k, 0] - x1)) < 1.6 * a
        ]
        q0 = [k for k in near if 0.36 * w < b[k, 0] and b[k, 2] < 0.16 * w]
        desc = [
            k
            for k in near
            if b[k, 0] - b[k, 2] / 2 < 0.32 * w and b[k, 2] > 0.04 * w and k not in used
        ]
        if not desc:
            continue
        q = None
        flags = []
        if q0:
            k = min(
                q0,
                key=lambda k: (
                    abs(b[k, 1] - y1 - slope * (b[k, 0] - x1)) + 0.05 * (x1 - b[k, 0])
                ),
            )
            s = ocr([contrast(crop(im, b[k]))], "tiny")[0][0]
            q = quantity(s)
        if not q:
            if abs(t / r - round(t / r)) > 0.002 or not 1 <= round(t / r) <= 10000:
                continue
            q = round(t / r)
            flags.append("derived quantity")
        if abs(q * r - t) > 0.51:
            flags.append("amount mismatch")
        k = min(
            desc,
            key=lambda k: (
                abs(b[k, 1] - y1 - slope * (b[k, 0] - x1))
                - 0.025 * b[k, 2]
                + abs(b[k, 4] - slope) * a * 5
            ),
        )
        used.add(k)
        imgs.append(crop(im, b[k], 0.1, 1.13))
        out.append(["", q, None, None, r, t, flags])
    if not out:
        return [], [], []
    xs = [contrast(p) for p in imgs]
    cc = {m: ocr(xs, m) for m in ["latin", "tiny", EN]}
    for j, row in enumerate(out):
        votes = Counter()
        for m, l in cc.items():
            name = re.sub(r"^\s*[|!]*\s*(?:\d+[.\s|]+)?", "", l[j][0]).strip()
            if name:
                votes[name] += l[j][1] * (1.1 if m == "latin" else 1)
        if votes:
            row[0] = votes.most_common(1)[0][0]
    return out, imgs, cc
