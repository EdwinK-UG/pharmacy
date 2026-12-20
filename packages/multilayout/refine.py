from grid import *


def refine(im, g):
    # Search locally along each rule, requiring a continuous stroke over several rows.
    if g is None:
        return None
    knots, tracks, best = g
    width = im.shape[1]
    ts = tracks.copy()
    dx = round(width * 0.015)
    for i, y in enumerate(knots):
        start = max(0, round(y - 0.036 * width))
        end = min(im.shape[0], round(y + 0.036 * width))
        if end - start < 40:
            continue
        yy = np.linspace(start, end - 1, 92).astype(np.int32)
        offsets = at(g, yy)
        pixels = np.clip(
            np.round(offsets[:, :, None] + np.arange(-dx, dx + 1)).astype(np.int32),
            0,
            width - 1,
        )
        patch = im[yy[:, None, None], pixels].astype("f")
        shade = gaussian_filter1d(patch, 3, axis=2) - patch
        score = np.sort(shade, axis=0)[17:74].mean(0)
        score = gaussian_filter1d(score, 0.8, axis=1) * np.exp(
            -0.5 * (np.arange(-dx, dx + 1) / (0.7 * dx)) ** 2
        )
        peak = score.argmax(1)
        corrections = np.where(score.max(1) > 6, peak - dx, 0.0)
        ts[i] = tracks[i] + corrections
    return knots, ts, best


def noedge(x):
    h, w = x.shape
    if w < 8:
        return x
    a = x.copy()
    v = np.median(a, 0)
    for vec, im in [(v, a), (v[::-1], a[:, ::-1])]:
        stop = min(round(0.23 * h), w // 3)
        if stop < 1:
            continue
        center = np.percentile(vec, 72)
        dark = np.where(vec[:stop] < center - 22)[0]
        if len(dark) > 0:
            im[:, : dark[-1] + 1] = int(center)
    return a


def tighten(x, j):
    if j == 1:
        # Quantity is printed against the right hand rule.
        x = x[:, -min(x.shape[1], int(4.45 * x.shape[0])) :]
    if j == 5:
        x = x[:, -min(x.shape[1], int(5.0 * x.shape[0])) :]
    return noedge(x)


def denoise(ims):
    if not ims:
        return []
    ss = session("ink")
    W = [round(32 * x.shape[1] / x.shape[0]) for x in ims]
    result = [None] * len(ims)
    indices = np.argsort(W)
    for k in range(0, len(W), 12):
        ids = indices[k : k + 12]
        batch = np.zeros((len(ids), 1, 32, W[ids[-1]] + 6), "f")
        for j, i in enumerate(ids):
            batch[j, 0, :, 3 : 3 + W[i]] = (
                1.0 - cv2.resize(ims[i], (W[i], 32)).astype("f") / 255
            )
        a = ss.predict(batch)
        for j, i in enumerate(ids):
            result[i] = np.clip(255 - a[j, 0, :, 3 : 3 + W[i]] * 255, 0, 255).astype(
                "uint8"
            )
    return result


def trace(im, g):
    if g is None:
        return
    knots, tracks, best = g
    w = im.shape[1]
    ts = tracks.copy()
    # Dense line search over nearby slopes across six or more row heights
    # tolerates crossings by ticks that split long line segments.
    ratio = 1500.0 / w
    a = cv2.resize(im, (1500, round(im.shape[0] * ratio)), interpolation=cv2.INTER_AREA)
    z = cv2.morphologyEx(a, cv2.MORPH_BLACKHAT, np.ones((1, 9), "uint8"))
    z = np.clip((z.astype("f") - 4) / 28, 0, 1)
    z = cv2.GaussianBlur(z, (3, 1), 0.65)
    x = np.arange(-28, 29)
    base = np.linspace(-0.095, 0.095, 15)
    for i, yy in enumerate(knots * ratio):
        Y = np.arange(max(0, int(yy - 88)), min(a.shape[0], int(yy + 89)), 2)
        if len(Y) < 25:
            continue
        slope = (tracks[min(len(knots) - 1, i + 1)] - tracks[max(0, i - 1)]) / (
            knots[min(len(knots) - 1, i + 1)] - knots[max(0, i - 1)]
        )
        centers = tracks[i] * ratio
        dx = (Y - yy)[None, None, :] * (slope[:, None] + base[None, :])[:, :, None]
        idx = np.rint(centers[:, None, None] + dx).astype(np.int32)
        cov = z[
            Y[None, None, :, None],
            np.clip(idx[:, :, :, None] + x[None, None, None, :], 0, a.shape[1] - 1),
        ].mean(2)
        score = (
            cov
            * np.exp(-0.5 * (x / 29) ** 2)[None, None, :]
            * np.exp(-0.5 * (base / 0.15) ** 2)[None, :, None]
        )
        offsets = score.max(1).argmax(1) - 28
        ts[i] += np.where(score.max((1, 2)) > 0.245, offsets / ratio, 0.0)
    return knots, ts, best
