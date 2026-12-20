"""Read printed columns from a local heading band, independent of supplier."""

import re
import numpy as np
from engine import ocr, crop, contrast
from readgrid import expiry, months
from voting import cleanbatch

labels = {
    "name": (
        "descriptionofgoods",
        "itemdescription",
        "description",
        "product",
        "productname",
        "itemname",
        "item",
        "particulars",
        "drugname",
    ),
    "price": ("rate", "price", "unitprice", "unitcost", "cost", "priceugx"),
    "amount": (
        "amount",
        "total",
        "value",
        "totalamount",
        "lineamount",
        "totalprice",
        "amountugx",
        "netamount",
    ),
    "qty": ("quantity", "qty", "billedqty", "billed", "units"),
    "batch": ("batch", "batchno", "lot", "lotno", "batchnumber"),
    "date": ("expiry", "expdate", "expirydate", "exp", "expires", "expdt"),
    "unit": ("per", "uom", "unit"),
}
aliases = {s: k for k, v in labels.items() for s in v}


def number(s):
    s = s.strip(" |()").replace(" ", "")
    if re.fullmatch(r"\d[0-9,]*\.00[1I]", s) and (
        "," in s or len(s.split(".")[0]) >= 4
    ):
        s = s[:-1]
    if re.fullmatch(r"\d{1,3}(?:\.\d{3})+", s):
        s = s.replace(".", "")
    if not re.fullmatch(r"(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?", s):
        return None
    return float(s.replace(",", ""))


def month(s):
    s = s.strip(" |").lower().replace("ju|", "jul")
    m = re.fullmatch(r"([a-z]{3}|\d{1,2})[-/ .](?:20)?(\d\d)", s)
    if not m:
        return expiry(s)
    k = int(m[1]) if m[1].isdigit() else months.index(m[1]) + 1 if m[1] in months else 0
    if 1 <= k <= 12:
        return f"20{m[2]}-{k:02}"


def headings(b, t):
    hits = [
        (i, aliases.get(re.sub("[^a-z]", "", s.lower()))) for i, (s, c) in enumerate(t)
    ]
    hits = [(i, k) for i, k in hits if k]
    best = {}
    for i, key in hits:
        if key != "price":
            continue
        x, y, _, h, _ = b[i]
        near = sorted(hits, key=lambda p: abs(b[p[0], 1] - y))
        d = {}
        for j, k in near:
            if abs(b[j, 1] - y) < max(h, b[j, 3]) * 2.8:
                d.setdefault(k, j)
        if {"name", "price", "amount", "qty"} <= d.keys() and len(d) > len(best):
            best = d
    return best


def parse(im, b, t):
    d = headings(b, t)
    if not d:
        return
    centers = {k: b[i, 0] for k, i in d.items()}
    ix = list(d.values())
    height = np.median(b[ix, 3])
    # Estimate page tilt using labels on the main baseline.
    main = [d[k] for k in ("name", "price", "amount", "batch", "date") if k in d]
    slope = np.clip(np.polyfit(b[main, 0], b[main, 1], 1)[0], -0.12, 0.12)
    yy = b[:, 1] - slope * b[:, 0]
    start = max(yy[ix]) + 0.6 * height
    buckets = {k: [] for k in d}
    for i, ((x, y, w, h, a), (s, c)) in enumerate(zip(b, t)):
        if yy[i] < start or not 0.4 * height < h < 2.25 * height:
            continue
        k = min(
            [z for z in centers if z != "unit" or number(s) is None],
            key=lambda k: abs(centers[k] - x),
        )
        if k == "name" and (w < 2.6 * height or not re.search("[A-Za-z]", s)):
            continue
        buckets[k].append(i)
    names = buckets["name"]
    if not names:
        return
    pics = [contrast(crop(im, b[i])) for i in names]
    latin = [ocr([x], "latin")[0] for x in pics]
    # Recheck the batch in the unenhanced image before accepting a disputed code.
    candidates = buckets.get("batch", [])
    raw = [crop(im, b[k]) for k in candidates]
    codes = dict(zip(candidates, zip(ocr(raw, "lot"), ocr(raw, "latin"))))
    out = []
    images = []
    used = set()
    for pos, i in enumerate(names):

        def near(key):
            return sorted(
                [
                    j
                    for j in buckets.get(key, [])
                    if abs(yy[j] - yy[i]) < 0.78 * max(height, b[i, 3])
                ],
                key=lambda j: abs(yy[j] - yy[i]),
            )

        def cell(key):
            a = near(key)
            return t[a[0]][0] if a else ""

        amounts = [j for j in near("amount") if j not in used and number(t[j][0])]
        if not amounts:
            continue
        j = amounts[0]
        a = number(t[j][0])
        p = number(cell("price"))
        qtxt = cell("qty")
        match = re.match(r"^(\d+(?:\.\d+)?)", qtxt)
        q = float(match[1]) if match else None
        # A detector may join the quantity, unit and price into a single box.
        for k in near("price") + near("qty"):
            m = re.fullmatch(
                r"(\d+(?:\.\d+)?)\s*[a-zA-Z]+[| ]*([0-9,.]+)[|)]?", t[k][0]
            )
            if m and number(m[2]) and not p:
                q, p = float(m[1]), number(m[2])
        flags = []
        if not p:
            continue
        if not q:
            cx = centers["qty"]
            gap = min(abs(cx - v) for key, v in centers.items() if key != "qty")
            cy = b[j, 1] + slope * (cx - b[j, 0])
            region = crop(
                im, (cx + 0.19 * gap, cy, 0.63 * gap, height * 1.14, slope), 0, 1
            )
            digit, confidence = ocr([contrast(region)], "tiny")[0]
            if (
                digit.isdigit()
                and digit.isascii()
                and confidence > 0.84
                and 0 < int(digit) <= 10000
                and abs(int(digit) * p - a) < 0.51
            ):
                q = int(digit)
        if not q:
            if abs(a / p - round(a / p)) > 0.002 or not 1 <= round(a / p) <= 10000:
                continue
            q = round(a / p)
            flags.append("derived quantity")
        if abs(p * q - a) > 0.51:
            flags.append("amount mismatch")
        batch = cleanbatch(cell("batch"))
        if near("batch") and batch not in ("PRIMARYBATCH", "NA"):
            k = near("batch")[0]
            (s1, c1), (s2, c2) = codes[k]
            if (
                cleanbatch(s1) == cleanbatch(s2)
                and min(c1, c2) > 0.92
                and t[k][1] < 0.96
                and cleanbatch(s1) != batch
            ):
                batch = cleanbatch(s1)
                flags.append("verify disputed batch")
        if batch in ("PRIMARYBATCH", "NA"):
            batch = ""
        exp = month(cell("date"))
        if "date" in d and not exp:
            flags.append("verify missing expiry")
        name, conf = latin[pos]
        name = name.replace("( ", "(").replace(" )", ")")
        if conf < 0.8 and t[i][1] > conf:
            name = t[i][0]
        if name.lower().strip() in (
            "total",
            "subtotal",
            "grand total",
            "tax",
            "discount",
        ):
            continue
        out.append([name, q, batch or None, exp, p, a, flags])
        images.append(pics[pos])
        used.add(j)
    if out:
        return out, images, {"latin": [(r[0], 1.0) for r in out]}


def adaptive(im, b):
    return parse(im, b, ocr([contrast(crop(im, k)) for k in b], "tiny"))
