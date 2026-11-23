#!/usr/bin/env python3
"""像素级校验 _shots 里的截图。

本机的 agent 模型读不了图，所以用客观像素数据代替肉眼：
  - 四角 alpha（透明窗口的角应该是透明的，不该有白角）
  - 外圈 1px 近白像素数（检测 Windows 自动直角边框 / 双重边框 / 白边）
  - 非透明包围盒（内容是否铺满预期区域）
  - 透明度直方图（透明 / 实心占比）
  - 任务栏条：内容是否只占预期的那条边

用法：
  python scripts/analyze_shots.py            # 人类可读
  python scripts/analyze_shots.py --json     # JSON，给报告引用
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

from PIL import Image

SHOTS = Path(__file__).resolve().parent.parent / "_shots"
BG = (24, 28, 36, 255)

# 任务栏条：请求厚度 30 DIP，Windows 实测最薄约 37（横向）/ 32（纵向）
STRIP_EXPECT = {
    "4-taskbar-top.png": ("horizontal", 30, 45),
    "4-taskbar-bottom.png": ("horizontal", 30, 45),
    "4-taskbar-left.png": ("vertical", 30, 45),
    "4-taskbar-right.png": ("vertical", 30, 45),
}


def flatten(img: Image.Image, bg=BG) -> Image.Image:
    out = Image.new("RGBA", img.size, bg)
    out.alpha_composite(img)
    return out.convert("RGB")


def analyze(name: str) -> dict:
    path = SHOTS / name
    if not path.exists():
        return {"file": name, "missing": True}
    img = Image.open(path).convert("RGBA")
    w, h = img.size
    px = img.load()

    corners = [px[0, 0], px[w - 1, 0], px[0, h - 1], px[w - 1, h - 1]]

    def near_white(c) -> bool:
        return c[0] > 235 and c[1] > 235 and c[2] > 235

    ring = 0
    total = 0
    for x in range(w):
        for y in (0, h - 1):
            total += 1
            if near_white(px[x, y]):
                ring += 1
    for y in range(h):
        for x in (0, w - 1):
            total += 1
            if near_white(px[x, y]):
                ring += 1

    alpha = img.getchannel("A")
    hist = alpha.histogram()
    n = w * h
    transparent = sum(hist[:8])
    opaque = sum(hist[248:])
    bbox = img.getbbox()

    flat = flatten(img)
    fp = flat.load()
    bg_hits = 0
    for y in range(0, h, 2):
        for x in range(0, w, 2):
            c = fp[x, y]
            if abs(c[0] - BG[0]) < 6 and abs(c[1] - BG[1]) < 6 and abs(c[2] - BG[2]) < 6:
                bg_hits += 1
    sampled = len(range(0, h, 2)) * len(range(0, w, 2))

    info = {
        "file": name,
        "width": w,
        "height": h,
        "corner_alpha": [c[3] for c in corners],
        "corner_rgb": [[c[0], c[1], c[2]] for c in corners],
        "white_ring": ring,
        "white_ring_total": total,
        "bbox": list(bbox) if bbox else None,
        "transparent_pct": round(100 * transparent / n, 2),
        "opaque_pct": round(100 * opaque / n, 2),
        "background_pct": round(100 * bg_hits / max(1, sampled), 2),
    }

    expect = STRIP_EXPECT.get(name)
    if expect and bbox:
        orient, target, tol = expect
        if orient == "horizontal":
            thickness = bbox[3]
            span_ok = bbox[0] <= 2 and (w - bbox[2]) <= 2
        else:
            thickness = bbox[2]
            span_ok = bbox[1] <= 2 and (h - bbox[3]) <= 2
        info["strip"] = {
            "orientation": orient,
            "requested_thickness": target,
            "measured_thickness": thickness,
            "within_tolerance": thickness <= target + tol,
            "spans_full_length": span_ok,
        }

    return info


def main() -> int:
    as_json = "--json" in sys.argv
    names = sorted(p.name for p in SHOTS.glob("*.png") if not p.name.startswith("flat-"))
    results = [analyze(n) for n in names]
    if as_json:
        print(json.dumps(results, ensure_ascii=False, indent=2))
        return 0
    for r in results:
        if r.get("missing"):
            print(f"{r['file']}: MISSING")
            continue
        print(
            f"{r['file']}: {r['width']}x{r['height']} "
            f"cornerAlpha={r['corner_alpha']} whiteRing={r['white_ring']}/{r['white_ring_total']} "
            f"bbox={r['bbox']} transparent={r['transparent_pct']}% opaque={r['opaque_pct']}% "
            f"bg={r['background_pct']}%"
        )
        if "strip" in r:
            s = r["strip"]
            print(
                f"    strip: {s['orientation']} requested={s['requested_thickness']} "
                f"measured={s['measured_thickness']} withinTol={s['within_tolerance']} "
                f"spansFull={s['spans_full_length']}"
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
