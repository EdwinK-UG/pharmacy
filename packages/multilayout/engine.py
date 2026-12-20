import cv2, numpy as np,  json, re
from pathlib import Path
from functools import lru_cache

cv2.setNumThreads(1)
ROOT = Path(__file__).resolve().parent / "models"


from pyodide.ffi import run_sync
from js import infer, Float32Array

class session:
    def __init__(self, model):
        self.model = model

    def predict(self, tensor):
        x = np.ascontiguousarray(tensor, dtype=np.float32)
        out = run_sync(infer(self.model, x, json.dumps(x.shape)))
        return np.asarray(out.data.to_py()).copy().reshape(out.dims.to_py())


@lru_cache(None)
def alphabet(model):
    if model == "tiny":
        return json.loads((ROOT / "tiny.json").read_text())
    if model == "latin":
        return (
            [""]
            + [chr(i) for i in range(33, 127) if not chr(i).isalnum()]
            + list("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz ")
        )
    return json.loads((ROOT / "en.json").read_text())


def detect(im, side=2250):
    h, w = im.shape
    a, b = [max(32, round(i * side / max(w, h) / 32) * 32) for i in (w, h)]
    x = cv2.resize(im, (a, b), interpolation=cv2.INTER_AREA)
    t = (
        (x.astype("f") / 255.0)[None, :, :]
        - np.float32([0.485, 0.456, 0.406])[:, None, None]
    ) / np.float32([0.229, 0.224, 0.225])[:, None, None]
    ss = session("det")
    z = ss.predict(t[None])[0, 0]
    contours, _ = cv2.findContours(
        (z > 0.21).astype("uint8"), cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE
    )
    boxes = []
    for c in contours:
        (cx, cy), (u, v), r = cv2.minAreaRect(c)
        if r > 45:
            u, v, r = v, u, r - 90
        elif r < -45:
            u, v, r = v, u, r + 90
        if min(u, v) < 2 or max(u, v) < 4:
            continue
        pad = 1.4 * u * v / (2 * (u + v))
        if (
            z[
                max(0, int(cy) - 1) : int(cy) + 2, max(0, int(cx) - 1) : int(cx) + 2
            ].mean()
            < 0.12
            and u < 10
        ):
            continue
        boxes.append(
            (
                cx * w / a,
                cy * h / b,
                (u + 2 * pad) * w / a,
                (v + 2 * pad) * h / b,
                np.tan(np.deg2rad(r)),
            )
        )
    return np.array(sorted(boxes, key=lambda x: x[1])).reshape(-1, 5)


def crop(im, box, xpad=0.08, scale=1.12):
    cx, cy, w, h, ang = box
    nw, nh = max(3, round(w + 2 * xpad * h)), max(4, round(h * scale))
    mat = np.float32(
        [
            [1, -ang, cx - 0.5 * nw + 0.5 * ang * nh],
            [ang, 1, cy - 0.5 * nh - 0.5 * ang * nw],
        ]
    )
    return cv2.warpAffine(
        im,
        mat,
        (nw, nh),
        flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP,
        borderMode=cv2.BORDER_REPLICATE,
    )


def contrast(x):
    lo, hi = np.percentile(x, [2, 92])
    return np.clip(245 - (hi - x) * (230 / max(14, hi - lo)), 0, 255).astype("uint8")


def ocr(ims, model="latin", stretch=1, raw=False):
    if not len(ims):
        return []
    ss = session("temp" if model == "lot" else model)
    v = alphabet("latin" if model == "lot" else model)
    widths = [
        min(1200, max(24, round(48 * stretch * x.shape[1] / x.shape[0]))) for x in ims
    ]
    order = np.argsort(widths)
    answers = [None] * len(ims)
    for k in range(0, len(order), 12):
        ids = order[k : k + 12]
        width = max(96, (widths[ids[-1]] + 31) // 32 * 32)
        batch = np.zeros((len(ids), 3, 48, width), "f")
        for j, i in enumerate(ids):
            batch[j, :, :, : widths[i]] = (
                cv2.resize(ims[i], (widths[i], 48)).astype("f") / 127.5 - 1
            )
        a = ss.predict(batch)
        if model == "lot":
            weights = lot_weights()
            a = a @ weights["w"] + weights["b"]
        assert a.shape[-1] == len(v), (model, a.shape, len(v))
        if model in ("latin", "lot"):
            a = np.exp(a - a.max(-1, keepdims=True))
            a /= a.sum(-1, keepdims=True)
        for j, i in enumerate(ids):
            logits = a[j]
            ix = logits.argmax(1)
            keep = np.flatnonzero((ix != 0) & (ix != np.r_[-1, ix[:-1]]))
            st = "".join(v[ix[k]] for k in keep).strip()
            score = float(logits[keep, ix[keep]].mean()) if len(keep) else 0
            answers[i] = (st, score, logits) if raw else (st, score)
    return answers


@lru_cache(None)
def lot_weights():
    return dict(np.load(ROOT / "lot.npz"))
