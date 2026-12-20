from engine import *
def gaussian_filter1d(x,sigma,axis=-1):
    radius=int(4*sigma+.5)
    weights=np.exp(-.5*(np.arange(-radius,radius+1)/sigma)**2)
    def smooth(row):
        return np.convolve(np.pad(row,radius,mode="symmetric"),weights/weights.sum(),mode="valid")
    return np.apply_along_axis(smooth,axis,x)

# Relative positions of serial, description, quantity, batch, expiry, rate, amount and tax rules.
layout = np.array([-4.34, -3.84, 0, 1, 2, 2.79, 3.78, 5.26, 5.83])


def segments(im):
    h, w = im.shape
    a = cv2.resize(im, (1650, round(h * 1650 / w)), interpolation=cv2.INTER_AREA)
    a = cv2.createCLAHE(clipLimit=2.5, tileGridSize=(12, 16)).apply(a)
    lines = cv2.createLineSegmentDetector(0).detect(a)[0]
    if lines is None:
        return np.empty((0, 4))
    x, y, u, v = lines.reshape(-1, 4).T
    dy = abs(v - y)
    k = (u - x) / (v - y + 1e-9)
    ok = (dy > 38) & (abs(k) < 0.25)
    return np.array([((x + u) / 2)[ok], ((y + v) / 2)[ok], k[ok], dy[ok]]).T * [
        w / 1650,
        w / 1650,
        1,
        w / 1650,
    ]


def findgrid(im, L=layout, debug=False):
    h, w = im.shape
    seg = segments(im)
    if len(seg) < 6:
        return
    x, y, k, z = seg.T
    # Evaluate the consistency of the candidate rules at several heights.
    best = 0
    ans = None
    for yf in np.arange(0.23, 0.8, 0.09):
        ym = yf * h
        gap = np.maximum(0, abs(y - ym) - 0.5 * z)
        weight = np.minimum(0.24 * w, z) * np.exp(-gap / (w * 0.085))
        idx = np.argsort(-weight)[:55]
        xx = x + k * (ym - y)
        pts = xx[idx]
        scales = np.arange(0.050, 0.1005, 0.0008) * w
        # Candidate x at description/quantity boundary from any observed border.
        sc = np.tile(scales, len(idx) * len(L))
        b = (
            np.repeat(pts, len(L) * len(scales))
            - np.repeat(np.tile(L, len(idx)), len(scales)) * sc
        )
        ok = (
            (b >= 0.315 * w)
            & (b <= 0.59 * w)
            & (b + sc * L[-1] < 1.045 * w)
            & (b + sc * L[0] > -0.045 * w)
        )
        b = b[ok]
        sc = sc[ok]
        if not len(b):
            continue
        proj = np.bincount(
            np.clip(np.rint(xx).astype(int), 0, w - 1), weights=weight, minlength=w
        )
        score_map = gaussian_filter1d(proj, w * 0.004)
        scores = (
            score_map[
                np.clip(np.rint(b[:, None] + sc[:, None] * L).astype(int), 0, w - 1)
            ]
            * 0.01
        )
        scores = np.minimum(scores, 1.6)
        val = scores.sum(1) + 0.3 * (scores > 0.35).sum(1)
        m = val.argmax()
        if val[m] > best:
            best = val[m]
            ans = (ym, b[m], sc[m], scores[m])
    if ans is None:
        return
    ym, b, s, scores = ans
    if debug:
        print(
            "grid", round(best, 1), np.round([ym / h, b / w, s / w], 3), scores.round(1)
        )
    if best < 2.2 or (scores > 0.11).sum() < 3:
        return
    # Joint fit of width and perspective, then refine each local border.
    model = np.array([b, s, 0.0, 0.0, 0.0])
    x, y, k, z = seg.T
    mat = np.array(
        [
            np.ones((len(L), len(x))),
            L[:, None] * np.ones_like(x),
            np.tile((y - ym) / w, (len(L), 1)),
            L[:, None] * ((y - ym) / w),
            L[:, None] ** 2 * np.ones_like(x),
        ]
    )
    for ite in range(6):
        diff = abs((mat * model[:, None, None]).sum(0) - x)
        lab = diff.argmin(0)
        ix = np.arange(len(x))
        resid = diff[lab, ix]
        grad = (model[2] + model[3] * L[lab]) / w
        if ite == 0:
            resid = np.minimum(
                resid, abs(x + k * (ym - y) - b - s * L[lab]) + abs(y - ym) * 0.01
            )
        wt = np.exp(
            -0.5 * (resid / (s * (0.115 if ite < 2 else 0.075))) ** 2
        ) * np.minimum(w * 0.23, z)
        wt *= np.exp(-0.5 * ((k - grad) / (0.13 if ite == 0 else 0.065)) ** 2)
        if ite < 3:
            wt *= np.exp(-abs(y - ym) / (0.24 * w))
        A = mat[:, lab, ix].T
        prior = np.diag([0.3, 0.8, 0.4, 1.0, 1.8]) * np.sqrt(w * 0.12)
        model = np.linalg.lstsq(
            np.vstack((A * wt[:, None] ** 0.5, prior)),
            np.r_[x * wt**0.5, prior @ [b, s, 0.0, 0.0, 0.0]],
            rcond=None,
        )[0]

    def predict(y0):
        return (
            model[0]
            + model[1] * L
            + (y0 - ym) / w * (model[2] + model[3] * L)
            + model[4] * L**2
        )

    knots = np.arange(0, h + w * 0.04, w * 0.04)
    tracks = []
    for yy in knots:
        approx = predict(yy)
        gap = np.maximum(0, abs(y - yy) - z * 0.5)
        delta = x + k * (yy - y) - approx[lab]
        wt = np.minimum(w * 0.22, z) * np.exp(
            -gap / (w * 0.045)
            - 0.5 * (delta / (s * 0.115)) ** 2
            - 0.5 * ((k - grad) / 0.075) ** 2
        )
        shift = np.bincount(lab, weights=wt * delta, minlength=len(L)) / (
            0.012 * w + np.bincount(lab, weights=wt, minlength=len(L))
        )
        tracks.append(approx + shift)
    tracks = np.stack(tracks)
    if debug:
        print(
            "params",
            np.round(model / w, 4),
            "limits",
            np.round([tracks[0] / w, tracks[-1] / w], 3),
        )
    return (knots, tracks, best)


def at(grid, y):
    knots, tracks, _ = grid
    return np.array([np.interp(y, knots, v) for v in tracks.T]).T
