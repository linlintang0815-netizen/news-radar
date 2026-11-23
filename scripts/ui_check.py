"""UI 对齐验收自检（无图模型用）。

用法:
  python scripts\\ui_check.py stats <png>      像素统计：蓝 chip / 红涨 / 绿跌 / 列填充
  python scripts\\ui_check.py crop <png> <out> <l> <t> <r> <b>   裁切区域，供 ascii_view.py 细读

stats 输出:
  size / 背景色 / 蓝·红·绿·亮 像素数 / 每行色块分布 / 最右非背景 x
"""

import sys
from collections import Counter

from PIL import Image

RAMP_THRESHOLD = 25


def classify(r, g, b):
    if b > r + 25 and b > g + 25:
        return "B"
    if r > g + 30 and r > b + 30:
        return "R"
    if g > r + 20 and g > b + 20:
        return "G"
    return None


def stats(path):
    im = Image.open(path).convert("RGB")
    w, h = im.size
    px = im.load()

    counts = Counter()
    row_color = [Counter() for _ in range(h)]
    rightmost = -1
    leftmost = w
    for y in range(h):
        for x in range(w):
            r, g, b = px[x, y]
            lum = (r * 299 + g * 587 + b * 114) // 1000
            if lum <= RAMP_THRESHOLD:
                continue
            rightmost = max(rightmost, x)
            leftmost = min(leftmost, x)
            c = classify(r, g, b)
            if c:
                counts[c] += 1
                row_color[y][c] += 1
            elif lum > 200:
                counts["W"] += 1

    print(f"file {path}")
    print(f"size {w}x{h}")
    print(f"non-bg extent x [{leftmost}, {rightmost}]  (右边界距右边 {w - 1 - rightmost}px)")
    print(f"pixels blue={counts['B']} red={counts['R']} green={counts['G']} white={counts['W']}")

    # 把连续的有色行聚成带，便于逐行核对红涨绿跌
    bands = []
    cur = None
    for y in range(h):
        c = row_color[y]
        if c:
            key = max(c, key=lambda k: c[k])
            if cur and cur["key"] == key and y - cur["y1"] <= 2:
                cur["y1"] = y
                cur["n"] += sum(c.values())
            else:
                if cur:
                    bands.append(cur)
                cur = {"key": key, "y0": y, "y1": y, "n": sum(c.values())}
        elif cur:
            bands.append(cur)
            cur = None
    if cur:
        bands.append(cur)
    for band in bands:
        print(f"  y {band['y0']:>4}-{band['y1']:<4} {band['key']} x{band['n']}")


def crop(src, dst, box):
    im = Image.open(src).convert("RGB")
    im.crop(box).save(dst)
    print(f"saved {dst} {Image.open(dst).size}")


if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "stats":
        for p in sys.argv[2:]:
            stats(p)
            print()
    elif cmd == "crop":
        crop(sys.argv[2], sys.argv[3], tuple(int(v) for v in sys.argv[4:8]))
    else:
        raise SystemExit(f"unknown command {cmd}")
