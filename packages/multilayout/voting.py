from readgrid import *
from refine import *

EN = "en_PP-OCRv5_rec_mobile"


def cleanbatch(s):
    return re.sub("[^a-zA-Z0-9]", "", s.upper())


def value(s, j):
    if j == 0:
        return " ".join(s.split()).strip(" |")
    if j == 1:
        return quantity(s)
    if j == 2:
        return cleanbatch(s)
    if j == 3:
        return expiry(s)
    return money(s)


def collect(im, patches, b):
    data = {}
    n = len(patches)
    for j in range(6):
        pp = [p[j] for p in patches]
        pics = [tighten(x, j) for x, k in pp]
        cells0 = [contrast(x) for x in pics]
        sets = {"c": cells0}
        if j in [1, 2]:
            sets["i"] = denoise(cells0)
        if j in [0, 2, 3, 4, 5]:
            sets["b"] = [
                contrast(crop(im, b[k], 0.035, 1.05))
                if k >= 0
                and b[k, 2] < x.shape[1] * 1.22
                and b[k, 2] > 0.45 * x.shape[1]
                else contrast(x)
                for x, k in pp
            ]
        if j == 0:
            sets["o"] = pics
        choices = [("c", "tiny")]
        if j == 0:
            choices += [("c", "latin"), ("b", "latin"), ("o", "tiny"), ("c", EN)]
        if j == 1:
            choices += [("i", "tiny"), ("i", "latin")]
        if j == 2:
            choices += [
                ("i", "tiny"),
                ("c", "lot"),
                ("i", "lot"),
                ("b", "tiny"),
                ("i", "latin"),
            ]
        if j == 3:
            choices += [("c", "latin"), ("b", "tiny"), ("b", "latin")]
        if j == 4:
            choices += [("b", "tiny")]
        if j == 5:
            choices += [("b", "tiny")]
        data[j] = {}
        for tag, m in choices:
            data[j][tag + m] = ocr(sets[tag], m)
    return data


def select(col, idx, j, threshold=0.0):
    opts = Counter()
    for key, readings in col.items():
        txt, conf = readings[idx]
        v = value(txt, j)
        if not v or conf < threshold:
            continue
        if j == 2 and (len(v) > 22 or len(v) < 2):
            continue
        wt = max(0.06, 1 - 4 * (1 - conf))
        if key.endswith("tiny"):
            wt *= 0.76
        if j == 2 and "lot" in key:
            wt *= 1.5
        if j == 0:
            if key == "clatin":
                wt *= 1.7
            if key == "blatin":
                wt *= 1.6
            if key == "itiny":
                wt *= 0.47
        opts[v] += wt
    return opts


def result(data):
    rows = []
    for idx in range(len(data[0]["ctiny"])):
        votes = [select(data[j], idx, j) for j in range(6)]
        fields = [v.most_common(1)[0][0] if v else None for v in votes]
        name, q, batch, exp, p, a = fields
        flags = []
        if p and a and a / p in votes[1] and abs(p * (q or 0) - a) > 0.51:
            q = int(a / p)
        if q and p and q * p in votes[5] and abs(q * p - (a or 0)) > 0.51:
            a = q * p
        if p and q and not a:
            a = round(p * q, 2)
            flags.append("derived amount")
        elif p and a and not q and a % p == 0:
            q = int(a / p)
            flags.append("derived quantity")
        elif a and q and not p:
            p = round(a / q, 2)
            flags.append("derived price")
        if p and q and a and abs(p * q - a) > 0.51:
            flags.append("amount mismatch")
            if votes[1][q] >= 1.1 and votes[4][p] >= 0.45:
                flags.append("derived amount, observed " + str(a))
                a = round(p * q, 2)
        rows.append([name, q, batch, exp, p, a, flags])
    return rows
