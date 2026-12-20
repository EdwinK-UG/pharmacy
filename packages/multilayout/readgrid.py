from grid import *
from datetime import date
from collections import Counter
def distance(a,b):
    prev=list(range(len(b)+1))
    for i,ch in enumerate(a,1):
        row=[i]
        for j,c in enumerate(b,1):
            row.append(min(row[-1]+1,prev[j]+1,prev[j-1]+(ch!=c)))
        prev=row
    return prev[-1]

months = "jan feb mar apr may jun jul aug sep oct nov dec".split()


def expiry(s):
    s = s.strip(" ,|.").lower().replace(" ", "")
    s = re.sub(r"(?<=\d)[oc]$", "0", s)
    m = re.fullmatch(r"[0-3o][\doli]?[^a-z]?([a-z]{3,4})[^\d]?(?:20)?(\d\d)", s)
    if not m:
        return
    d, k = min((distance(n, m[1]), j + 1) for j, n in enumerate(months))
    if d <= 1:
        return "20%s-%02d" % (m[2], k)


def money(s):
    s = s.strip(" ,|").replace(" ", "").replace("O", "0").replace("o", "0")
    s = re.sub(r"(?<=[.,]0)C$", "0", s)
    m = re.fullmatch(r"([0-9]{1,3}(?:[,\.]?\d{3})*)[.,](\d{2})", s)
    if not m:
        return
    return float(re.sub("[.,]", "", m[1]) + "." + m[2])


def quantity(s):
    m = re.match(r"^[^A-Za-z\d]{0,2}(\d{1,4})\s*[a-zA-Z]", s.strip())
    if m:
        return int(m[1])


def orient(im):
    if im.shape[1] > im.shape[0]:
        im = cv2.rotate(im, cv2.ROTATE_90_CLOCKWISE)
    boxes = detect(im, 1420)
    bb = boxes[
        (boxes[:, 2] > 2.6 * boxes[:, 3])
        & (abs(boxes[:, 4]) < 0.17)
        & (boxes[:, 3] > im.shape[0] * 0.006)
    ]
    if len(bb) > 16:
        bb = bb[np.linspace(0, len(bb) - 1, 16).astype(int)]
    if len(bb):
        c = [crop(im, b) for b in bb]
        a = ocr(c + [x[::-1, ::-1] for x in c], "tiny")

        def score(s):
            return sum(
                (p**4 + 0.6 * int(expiry(t) != None or money(t) != None)) for t, p in s
            )

        if score(a[len(c) :]) > score(a[: len(c)]):
            return im[::-1, ::-1].copy()
    return im


def structure(im, g, b, debug=False):
    h, w = im.shape
    xx = at(g, b[:, 1])
    p = (xx[:, 7] - xx[:, 2]) * 0.041
    z = (xx < b[:, 0, None]).sum(1) - 1
    valid = (
        (b[:, 3] > 0.48 * p)
        & (b[:, 3] < 1.53 * p)
        & (abs(b[:, 4]) < 0.18)
        & (b[:, 2] > 0.55 * p)
    )
    idx = np.flatnonzero(valid & (z == 4))
    if not len(idx):
        return
    rows = ocr([contrast(crop(im, b[i], 0.01, 1.02)) for i in idx], "tiny")
    good = [i for i, (s, c) in zip(idx, rows) if expiry(s)]
    if len(good) < 2:
        return
    # Find a contiguous run of expiry cells, including sparse missing dates.
    groups = np.split(
        good, np.flatnonzero(np.diff(b[good, 1]) > 4.6 * p[good[:-1]]) + 1
    )
    anchors = max(groups, key=len)
    if len(anchors) < 2:
        return
    yy = b[anchors, 1]
    sc = p[anchors]
    ratio = np.diff(yy) / ((sc[1:] + sc[:-1]) / 2)
    a = ratio[(ratio > 0.66) & (ratio < 1.37)]
    fact = np.median(a) if len(a) else 1.0
    if debug:
        print(
            "dates",
            len(anchors),
            "pitch",
            round(fact, 3),
            "gap",
            np.round(ratio[abs(ratio - fact) > 0.27], 2),
        )
    seq = np.r_[0, np.cumsum(np.round(ratio / fact).astype(int))]
    Y = np.interp(np.arange(seq[-1] + 1), seq, yy)
    # Add missing outer dates when the price column continues.
    prices = np.flatnonzero(valid & (z == 5) & (b[:, 2] > p * 1.75))
    price_ocr = ocr([crop(im, b[i], 0.02, 1.05) for i in prices], "tiny")
    yyprice = b[[i for i, (s, c) in zip(prices, price_ocr) if money(s) != None], 1]
    for side in (0, -1):
        for _ in range(4):
            step = (-1 if side == 0 else 1) * np.median(
                np.diff(Y[:6] if side == 0 else Y[-6:])
            )
            center = Y[side] + step
            if not len(yyprice) or np.min(abs(yyprice - center)) > 0.46 * abs(step):
                break
            Y = np.r_[center, Y] if side == 0 else np.r_[Y, center]
    n = len(Y)
    if n < 2 or n > 160 or min(np.diff(Y)) < 3:
        return
    pts = at(g, Y)
    pitch = gaussian_filter1d(np.gradient(Y), 1.8)
    columns = [None] * 7
    dates = pts[:, 4:6].mean(1)
    # Match neighbouring columns to row centres and smoothly estimate the local tilt.
    for col in [4, 5, 6, 3, 2, 1]:
        left, right = pts[:, col], pts[:, col + 1]
        cx = (left + right) / 2
        xp = left + np.minimum((right - left) * 0.5, pitch * 4) if col == 1 else cx
        prev = {1: 2, 2: 3, 3: 4, 4: None, 5: 4, 6: 5}[col]
        use = valid & (z == col)
        if col == 1:
            use &= b[:, 2] > 1.7 * p
        ix = np.flatnonzero(use)

        bx, by, bw, bh, ang = b[ix].T
        if prev == None:
            yhat, tilt = Y.copy(), np.zeros(n)
        else:
            px, py, pa, _ = columns[prev]
            tilt = pa.copy()
            yhat = py + pa * (xp - px)
        if not len(ix):
            columns[col] = xp, yhat, tilt, np.full(n, -1, dtype=int)
            continue
        bias = residual = np.zeros(n)
        # Centre pitch and robust phase from text boxes.
        for rep in range(3):
            delta = (
                by[None, :]
                - yhat[:, None]
                - (bx[None, :] - xp[:, None]) * tilt[:, None]
            ) / pitch[:, None]
            chi = abs(delta)
            if col == 1:
                chi += np.minimum(
                    1.2,
                    abs((bx - bw * 0.5)[None, :] - left[:, None])
                    / pitch[:, None]
                    * 0.19,
                )
            pick = chi.argmin(1)
            ii = np.arange(n)
            match = abs(delta[ii, pick]) < 0.50
            if col == 1:
                match &= chi[ii, pick] < 0.8
            if not np.any(match):
                break
            bias = delta[ii, pick]

            def smooth(x, mask, sig=3.0):
                return gaussian_filter1d(np.where(mask, x, 0.0), sig) / (
                    1e-6 + gaussian_filter1d(mask.astype(float), sig)
                )

            residual = smooth(bias, match, 2.0)
            if col != 4:
                yhat += pitch * residual
            # Estimate change in row tilt from adjacent observed columns.
            if prev != None:
                dx = xp - px
                obs = (yhat - py) / dx
                slope = np.clip(obs, -0.13, 0.13)
                if col == 1:
                    ok = match & (abs(ang[pick] - slope) < 0.035)
                    slope = np.where(ok, ang[pick], slope)
                tilt = gaussian_filter1d(slope, 1.4)
            elif rep == 0:
                tilt = smooth(ang[pick], match & (abs(ang[pick]) < 0.08), 3)
        if col != 4:
            yhat += np.where(match, 0.7 * pitch * (bias - residual), 0)
        matched = np.where(match, ix[pick], -1)
        columns[col] = xp, yhat, tilt, matched
    if debug:
        print(
            "rows",
            n,
            [
                (
                    int(sum(c[3] >= 0)),
                    round((c[1][0] - Y[0]) / pitch[0], 2),
                    round((c[1][-1] - Y[-1]) / pitch[-1], 2),
                )
                for c in columns[1:]
            ],
        )
    return Y, pitch, columns


def cells(im, g, b, table):
    Y, pitch, cols = table
    out = []
    for i, pp in enumerate(pitch):
        line = []
        for j in range(1, 7):
            x, y, s, idx = [q[i] for q in cols[j]]
            l, r = at(g, y)[j : j + 2]
            # Trim vertical rules. Preserve the full height of the printed row.
            pad = pp * 0.08
            if j == 1:
                r = (
                    min(r, x + (0.5 * b[idx, 2] if idx >= 0 else r - x) + 0.6 * pp)
                    if idx >= 0
                    else r
                )
                if idx >= 0:
                    r = min(at(g, y)[2], max(r, b[idx, 0] + b[idx, 2] / 2 + 0.45 * pp))
            box = ((l + r) / 2, y + ((l + r) / 2 - x) * s, r - l - 2 * pad, pp, s)
            img = crop(im, box, 0, 1.0)
            line.append((img, idx))
        out.append(line)
    return out
